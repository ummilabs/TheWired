//! What on-device translation downloads, keeps and hands to the page
//! (docs/TRANSLATION.md).
//!
//! The translating itself happens in a worker of the page. This module holds
//! its engine (one WebAssembly file) and its language models: it fetches them
//! when the person has said yes, checks them, and reads them back. The page
//! names a file by its language pair and never by a path or an address. Every
//! file is pinned in `translate/catalog.json` by size and SHA-256, packed and
//! unpacked, and nothing else can be downloaded.

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use sha2::{Digest, Sha256};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, State};
use tokio::sync::watch;

use crate::llm::download::{self, DownloadEvent, DownloadSpec};
use crate::llm::{download_client, free_disk_bytes, ErrorCode, LlmError};

/// Where the files of the catalogue are. Another host serves them under the
/// same paths; the digests make sure that they are the same files.
const MODEL_HOST: &str = "https://firefox-settings-attachments.cdn.mozilla.net/";

/// The engine's name next to the language pairs (`es>en`).
const ENGINE_ID: &str = "engine";

/// One file, as it is served (zstd) and as it is kept.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PinnedFile {
    kind: String,
    path: String,
    size: u64,
    sha256: String,
    raw_size: u64,
    raw_sha256: String,
}

#[derive(serde::Deserialize)]
struct Pair {
    precision: String,
    files: Vec<PinnedFile>,
}

#[derive(serde::Deserialize)]
struct Catalog {
    engine: PinnedFile,
    pairs: BTreeMap<String, Pair>,
}

fn catalog() -> &'static Catalog {
    static CATALOG: OnceLock<Catalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("translate/catalog.json")).expect("the catalogue is checked by a test")
    })
}

/// The files of `id`, or an error for an id the catalogue does not have. An id
/// becomes a folder name, so nothing else may get past here.
fn files_of(id: &str) -> Result<&'static [PinnedFile], LlmError> {
    if id == ENGINE_ID {
        return Ok(std::slice::from_ref(&catalog().engine));
    }
    catalog()
        .pairs
        .get(id)
        .map(|pair| pair.files.as_slice())
        .ok_or_else(|| LlmError::new(ErrorCode::UnknownModel, "These languages can't be translated."))
}

/// `<app_local_data_dir>/translate[_<instance>]`.
fn base_dir(app: &AppHandle) -> Result<PathBuf, LlmError> {
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|e| LlmError::new(ErrorCode::Io, format!("app data directory: {e}")))?;
    Ok(data.join(format!("translate{}", crate::keystore::instance_suffix())))
}

/// `es>en` is kept in `es-en`: Windows takes no `>` in a name.
fn folder(base: &Path, id: &str) -> PathBuf {
    base.join(id.replace('>', "-"))
}

/// Here, and unchanged since it was checked against the digest that is pinned
/// now: a file from an older catalogue is fetched again.
fn is_installed(dir: &Path, files: &[PinnedFile]) -> bool {
    files.iter().all(|file| download::fingerprint_matches(&dir.join(&file.kind), &file.raw_sha256))
}

// ── state ──────────────────────────────────────────────────────────────────

#[derive(Default)]
pub struct TranslateState {
    /// The downloads that run or wait, and what stops each.
    downloads: Mutex<HashMap<String, watch::Sender<bool>>>,
    /// One download or removal at a time.
    turn: tokio::sync::Mutex<()>,
}

impl TranslateState {
    fn downloads(&self) -> MutexGuard<'_, HashMap<String, watch::Sender<bool>>> {
        self.downloads.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn register(&self, id: &str) -> Result<(watch::Receiver<bool>, Registered<'_>), LlmError> {
        let mut downloads = self.downloads();
        if downloads.contains_key(id) {
            return Err(LlmError::new(ErrorCode::Busy, "That download is already running."));
        }
        let (stop, stopped) = watch::channel(false);
        downloads.insert(id.to_string(), stop);
        Ok((stopped, Registered { state: self, id: id.to_string() }))
    }
}

/// Takes a download off the list, however it ends.
struct Registered<'a> {
    state: &'a TranslateState,
    id: String,
}

impl Drop for Registered<'_> {
    fn drop(&mut self) {
        self.state.downloads().remove(&self.id);
    }
}

// ── fetching ───────────────────────────────────────────────────────────────

/// Fetches what is missing of `files` into `dir`. Progress counts over all of
/// them, in the bytes that go over the network.
async fn fetch(
    client: &reqwest::Client,
    host: &str,
    dir: &Path,
    files: &[PinnedFile],
    cancel: &mut watch::Receiver<bool>,
    free: Option<u64>,
    on_event: &mut (dyn FnMut(DownloadEvent) + Send),
) -> Result<(), LlmError> {
    let total = files.iter().map(|file| file.size).sum();
    // Packed and unpacked copies are on the disk together for a moment.
    download::check_disk(files.iter().map(|file| file.size + file.raw_size).sum(), 0, free)?;
    let mut before = 0;
    for file in files {
        let dest = dir.join(&file.kind);
        if !download::fingerprint_matches(&dest, &file.raw_sha256) {
            let packed = dir.join(format!("{}.zst", file.kind));
            let spec = DownloadSpec {
                url: format!("{host}{}", file.path),
                dest: packed.clone(),
                size_bytes: file.size,
                sha256: file.sha256.clone(),
            };
            download::download_verified(client, &spec, cancel, free, &mut |event| {
                if let DownloadEvent::Progress { downloaded, .. } = event {
                    on_event(DownloadEvent::Progress { downloaded: before + downloaded, total });
                }
            })
            .await?;
            let pinned = file.clone();
            let unpacked = tokio::task::spawn_blocking(move || {
                let result = unpack(&packed, &dest, &pinned);
                download::remove_all(&packed);
                result
            });
            unpacked.await.map_err(|e| LlmError::new(ErrorCode::Io, format!("unpacking failed: {e}")))??;
        }
        before += file.size;
        on_event(DownloadEvent::Progress { downloaded: before, total });
    }
    on_event(DownloadEvent::Done);
    Ok(())
}

/// Unpacks a verified download to `dest`, which appears only when it is whole
/// and has the pinned digest. Reads no further than the pinned size.
fn unpack(packed: &Path, dest: &Path, file: &PinnedFile) -> Result<(), LlmError> {
    let part = download::part_path(dest);
    let result = unpack_into(packed, &part, file)
        .and_then(|()| std::fs::rename(&part, dest).map_err(|e| LlmError::io("finish the download", e)))
        .and_then(|()| download::write_fingerprint(dest, &file.raw_sha256));
    if result.is_err() {
        download::remove_all(dest);
    }
    result
}

fn unpack_into(packed: &Path, part: &Path, file: &PinnedFile) -> Result<(), LlmError> {
    let invalid = || LlmError::new(ErrorCode::HashMismatch, "The file does not match its expected checksum.");
    let source = std::fs::File::open(packed).map_err(|e| LlmError::io("read the downloaded file", e))?;
    let mut raw = ruzstd::decoding::StreamingDecoder::new(std::io::BufReader::new(source))
        .map_err(|_| invalid())?
        .take(file.raw_size + 1);
    let mut out = std::fs::File::create(part).map_err(|e| LlmError::io("write the download to disk", e))?;
    let mut digest = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut size = 0u64;
    loop {
        let n = raw.read(&mut buf).map_err(|_| invalid())?;
        if n == 0 {
            break;
        }
        size += n as u64;
        digest.update(&buf[..n]);
        out.write_all(&buf[..n]).map_err(|e| LlmError::io("write the download to disk", e))?;
    }
    out.sync_all().map_err(|e| LlmError::io("write the download to disk", e))?;
    if size == file.raw_size && hex::encode(digest.finalize()) == file.raw_sha256 {
        Ok(())
    } else {
        Err(invalid())
    }
}

/// The bytes of an installed file. One that has changed on the disk is checked
/// again, and removed when it is no longer the pinned one.
fn read_file(dir: &Path, files: &[PinnedFile], kind: &str) -> Result<Vec<u8>, LlmError> {
    let missing = || LlmError::new(ErrorCode::NotInstalled, "This language has not been downloaded.");
    let file = files.iter().find(|file| file.kind == kind).ok_or_else(missing)?;
    let path = dir.join(&file.kind);
    if !path.is_file() {
        return Err(missing());
    }
    download::ensure_verified(&path, file.raw_size, &file.raw_sha256)?;
    std::fs::read(&path).map_err(|e| LlmError::io("read the language files", e))
}

// ── commands ───────────────────────────────────────────────────────────────

#[derive(serde::Serialize)]
pub struct PairStatus {
    id: &'static str,
    precision: &'static str,
    /// The kinds of its files, in the order the engine takes them.
    files: Vec<&'static str>,
    download_bytes: u64,
    installed: bool,
}

#[derive(serde::Serialize)]
pub struct TranslateStatus {
    /// The person's languages in the system settings, the first one first.
    locales: Vec<String>,
    /// Who sees the download: shown before the person agrees to it.
    host: &'static str,
    engine_bytes: u64,
    engine_installed: bool,
    pairs: Vec<PairStatus>,
}

#[tauri::command]
pub async fn translate_status(app: AppHandle) -> Result<TranslateStatus, LlmError> {
    let base = base_dir(&app)?;
    let engine = std::slice::from_ref(&catalog().engine);
    Ok(TranslateStatus {
        locales: sys_locale::get_locales().collect(),
        host: MODEL_HOST.trim_start_matches("https://").split('/').next().unwrap_or_default(),
        engine_bytes: catalog().engine.size,
        engine_installed: is_installed(&folder(&base, ENGINE_ID), engine),
        pairs: catalog()
            .pairs
            .iter()
            .map(|(id, pair)| PairStatus {
                id,
                precision: &pair.precision,
                files: pair.files.iter().map(|file| file.kind.as_str()).collect(),
                download_bytes: pair.files.iter().map(|file| file.size).sum(),
                installed: is_installed(&folder(&base, id), &pair.files),
            })
            .collect(),
    })
}

/// Fetches the engine or a language pair. Call it only after the person agreed.
#[tauri::command]
pub async fn translate_download(
    app: AppHandle,
    state: State<'_, TranslateState>,
    id: String,
    on_event: Channel<DownloadEvent>,
) -> Result<(), LlmError> {
    let files = files_of(&id)?;
    let dir = folder(&base_dir(&app)?, &id);
    let (mut cancel, _registered) = state.register(&id)?;
    let _turn = tokio::select! {
        turn = state.turn.lock() => turn,
        _ = download::wait_cancelled(&mut cancel) => return Err(download::cancelled()),
    };
    std::fs::create_dir_all(&dir).map_err(|e| LlmError::io("create the translation folder", e))?;
    let free = free_disk_bytes(&dir);
    fetch(&download_client()?, MODEL_HOST, &dir, files, &mut cancel, free, &mut |event| {
        let _ = on_event.send(event);
    })
    .await
}

/// Stops a download. What has arrived is kept, and the next one goes on there.
#[tauri::command]
pub async fn translate_download_cancel(state: State<'_, TranslateState>, id: String) -> Result<(), LlmError> {
    if let Some(stop) = state.downloads().get(&id) {
        let _ = stop.send(true);
    }
    Ok(())
}

/// The bytes of one installed file, for the page's worker.
#[tauri::command]
pub async fn translate_file(app: AppHandle, id: String, kind: String) -> Result<Response, LlmError> {
    let files = files_of(&id)?;
    let dir = folder(&base_dir(&app)?, &id);
    tokio::task::spawn_blocking(move || read_file(&dir, files, &kind))
        .await
        .map_err(|e| LlmError::new(ErrorCode::Io, format!("reading failed: {e}")))?
        .map(Response::new)
}

#[tauri::command]
pub async fn translate_delete(app: AppHandle, state: State<'_, TranslateState>, id: String) -> Result<(), LlmError> {
    files_of(&id)?;
    let dir = folder(&base_dir(&app)?, &id);
    let _turn = state.turn.lock().await;
    match std::fs::remove_dir_all(&dir) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(LlmError::io("remove the language files", e)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn sha(bytes: &[u8]) -> String {
        hex::encode(Sha256::digest(bytes))
    }

    fn pack(raw: &[u8]) -> Vec<u8> {
        ruzstd::encoding::compress_to_vec(raw, ruzstd::encoding::CompressionLevel::Fastest)
    }

    fn pinned(kind: &str, raw: &[u8]) -> PinnedFile {
        let packed = pack(raw);
        PinnedFile {
            kind: kind.into(),
            path: format!("models/{kind}.zst"),
            size: packed.len() as u64,
            sha256: sha(&packed),
            raw_size: raw.len() as u64,
            raw_sha256: sha(raw),
        }
    }

    /// Serves `bodies` by path and notes what it was asked for.
    fn serve(bodies: HashMap<String, Vec<u8>>) -> (String, Arc<Mutex<Vec<String>>>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let host = format!("http://{}/", server.server_addr().to_ip().unwrap());
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                let path = request.url().trim_start_matches('/').to_string();
                log.lock().unwrap().push(path.clone());
                let _ = match bodies.get(&path) {
                    Some(body) => request.respond(tiny_http::Response::from_data(body.clone())),
                    None => request.respond(tiny_http::Response::from_string("no").with_status_code(404)),
                };
            }
        });
        (host, asked)
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("wired-translate-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    async fn run(host: &str, dir: &Path, files: &[PinnedFile]) -> (Result<(), LlmError>, Vec<DownloadEvent>) {
        let (_stop, mut cancel) = watch::channel(false);
        let mut events = Vec::new();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let result =
            fetch(&client, host, dir, files, &mut cancel, None, &mut |event| events.push(event)).await;
        (result, events)
    }

    #[test]
    fn the_catalogue_pins_every_file() {
        let catalog = catalog();
        assert!(catalog.pairs.len() > 100);
        let hex64 = |s: &str| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        for (id, files) in catalog
            .pairs
            .iter()
            .map(|(id, pair)| (id.as_str(), pair.files.as_slice()))
            .chain([(ENGINE_ID, std::slice::from_ref(&catalog.engine))])
        {
            for file in files {
                assert!(hex64(&file.sha256) && hex64(&file.raw_sha256), "{id} {}", file.kind);
                assert!(file.size > 0 && file.raw_size > file.size, "{id} {}", file.kind);
                assert!(!file.path.contains("..") && !file.path.contains("://"), "{id} {}", file.path);
                assert!(file.kind.bytes().all(|b| b.is_ascii_lowercase()), "{id} {}", file.kind);
            }
        }
    }

    #[test]
    fn every_language_goes_to_english_and_back() {
        for id in catalog().pairs.keys() {
            let (from, to) = id.split_once('>').unwrap();
            assert!(from == "en" || to == "en", "{id}");
            assert!(catalog().pairs.contains_key(&format!("{to}>{from}")), "{id}");
            assert!([from, to].iter().all(|l| l.bytes().all(|b| b.is_ascii_alphabetic() || b == b'-')), "{id}");
        }
    }

    #[test]
    fn only_ids_of_the_catalogue_name_a_folder() {
        for id in ["", "..", "../x", "es>en/..", "xx>en", "ENGINE"] {
            assert_eq!(files_of(id).unwrap_err().code, ErrorCode::UnknownModel, "{id}");
        }
        assert_eq!(files_of("es>en").unwrap().len(), 3);
        assert_eq!(files_of("en>ja").unwrap().len(), 4);
        assert_eq!(files_of(ENGINE_ID).unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_pair_is_fetched_checked_unpacked_and_read_back() {
        let dir = temp("ok");
        let (model, lex) = (vec![7u8; 400_000], b"a list of words".repeat(900));
        let files = [pinned("model", &model), pinned("lex", &lex)];
        let (host, asked) =
            serve(HashMap::from([(files[0].path.clone(), pack(&model)), (files[1].path.clone(), pack(&lex))]));
        assert!(!is_installed(&dir, &files));

        let (result, events) = run(&host, &dir, &files).await;
        result.unwrap();
        assert!(is_installed(&dir, &files));
        assert_eq!(read_file(&dir, &files, "lex").unwrap(), lex);
        assert_eq!(read_file(&dir, &files, "model").unwrap(), model);
        assert_eq!(read_file(&dir, &files, "vocab").unwrap_err().code, ErrorCode::NotInstalled);
        // Nothing packed is left, and the progress is one count over both files.
        assert!(!dir.join("model.zst").exists() && !dir.join("lex.zst").exists());
        let total = files[0].size + files[1].size;
        let counts: Vec<u64> = events
            .iter()
            .filter_map(|event| match event {
                DownloadEvent::Progress { downloaded, total: of } => {
                    assert_eq!(*of, total);
                    Some(*downloaded)
                }
                _ => None,
            })
            .collect();
        assert!(counts.is_sorted(), "{counts:?}");
        assert_eq!(counts.last(), Some(&total));
        assert_eq!(events.last(), Some(&DownloadEvent::Done));

        // A second time nothing is asked for.
        run(&host, &dir, &files).await.0.unwrap();
        assert_eq!(asked.lock().unwrap().len(), 2);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn other_bytes_are_refused_packed_or_unpacked() {
        let dir = temp("wrong");
        let (good, bad) = (vec![1u8; 50_000], vec![2u8; 50_000]);

        let file = pinned("model", &good);
        let (host, _) = serve(HashMap::from([(file.path.clone(), pack(&bad))]));
        let error = run(&host, &dir, std::slice::from_ref(&file)).await.0.unwrap_err();
        assert!(matches!(error.code, ErrorCode::HashMismatch | ErrorCode::UnexpectedResponse), "{error:?}");

        // The packed digest fits and what comes out of it does not.
        let file = PinnedFile { raw_sha256: sha(&good), ..pinned("model", &bad) };
        let (host, _) = serve(HashMap::from([(file.path.clone(), pack(&bad))]));
        assert_eq!(run(&host, &dir, std::slice::from_ref(&file)).await.0.unwrap_err().code, ErrorCode::HashMismatch);

        // It unpacks to more than the pinned size.
        let file = PinnedFile { raw_size: 10, ..pinned("model", &bad) };
        let (host, _) = serve(HashMap::from([(file.path.clone(), pack(&bad))]));
        assert_eq!(run(&host, &dir, std::slice::from_ref(&file)).await.0.unwrap_err().code, ErrorCode::HashMismatch);

        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "nothing of it stays");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_file_that_changed_on_the_disk_is_not_used() {
        let dir = temp("changed");
        let raw = vec![5u8; 9_000];
        let file = pinned("model", &raw);
        let files = std::slice::from_ref(&file);
        let (host, _) = serve(HashMap::from([(file.path.clone(), pack(&raw))]));
        run(&host, &dir, files).await.0.unwrap();

        std::fs::write(dir.join("model"), b"something else").unwrap();
        assert!(!is_installed(&dir, files));
        assert_eq!(read_file(&dir, files, "model").unwrap_err().code, ErrorCode::HashMismatch);
        assert!(!dir.join("model").exists());

        run(&host, &dir, files).await.0.unwrap();
        assert_eq!(read_file(&dir, files, "model").unwrap(), raw);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn a_full_disk_is_said_before_anything_is_fetched() {
        let dir = temp("full");
        let raw = vec![5u8; 9_000];
        let file = pinned("model", &raw);
        let (host, asked) = serve(HashMap::from([(file.path.clone(), pack(&raw))]));
        let (_stop, mut cancel) = watch::channel(false);
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let error = fetch(&client, &host, &dir, &[file], &mut cancel, Some(1_000), &mut |_| {}).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::InsufficientDisk);
        assert!(asked.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_download_is_registered_once_and_forgotten_when_it_ends() {
        let state = TranslateState::default();
        let (stopped, registered) = state.register("es>en").unwrap();
        assert_eq!(state.register("es>en").err().unwrap().code, ErrorCode::Busy);
        let _ = state.downloads()["es>en"].send(true);
        assert!(*stopped.borrow());
        drop(registered);
        assert!(state.register("es>en").is_ok());
    }
}
