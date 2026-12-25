//! Files dropped on the window.
//!
//! A drop gives the page the paths of the files, and the composer they were
//! dropped on needs their bytes. This is the only way the page can read a file
//! by its path, so naming a path is not enough: it must be one the operating
//! system has reported to this process as dropped. Each can be read once, only
//! the last few drops wait for that, and only the kinds of file a composer
//! takes are read. A dropped folder opens nothing.

use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use tauri::{DragDropEvent, Manager, State, Window, WindowEvent};

/// The largest file a composer takes (`MAX_FILE_SIZE` in `useFileUpload.ts`).
const MAX_BYTES: u64 = 100 * 1024 * 1024;

/// The kinds of file a composer takes: the keys of `EXT_TO_MIME` in
/// `useFileUpload.ts`. A test compares the two.
const EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "bmp", "mp4", "webm", "mov", "mp3", "ogg",
    "wav", "flac", "aac", "m4a", "pdf",
];

/// How many drops can wait. A composer reads its files one after the other, so
/// the next drop can come before it is done with the last one. A drop beside a
/// composer is never read, and must not wait for good.
const MAX_DROPS: usize = 10;

/// The files that were dropped and not read yet: one list for each drop, the
/// oldest first.
#[derive(Default)]
pub struct DroppedFiles(Mutex<VecDeque<Vec<PathBuf>>>);

impl DroppedFiles {
    fn drops(&self) -> MutexGuard<'_, VecDeque<Vec<PathBuf>>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Remembers what a composer may ask for of one drop.
    fn add(&self, dropped: &[PathBuf]) {
        let files: Vec<PathBuf> = dropped.iter().filter(|path| is_attachable(path)).cloned().collect();
        if files.is_empty() {
            return;
        }
        let mut drops = self.drops();
        if drops.len() == MAX_DROPS {
            drops.pop_front();
        }
        drops.push_back(files);
    }

    /// Whether `path` was waiting to be read. It no longer is afterwards.
    fn take(&self, path: &Path) -> bool {
        let mut drops = self.drops();
        let taken = drops.iter_mut().find_map(|files| {
            let at = files.iter().position(|file| file == path)?;
            Some(files.swap_remove(at))
        });
        drops.retain(|files| !files.is_empty());
        taken.is_some()
    }
}

/// Remembers what was dropped. The page hears of the same drop, but its command
/// is handled only after this has run: both happen on the main thread, in order.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
        window.state::<DroppedFiles>().add(paths);
    }
}

/// The bytes of a file that was dropped on the window. The composer shows the
/// error to the person, after "Not attached:".
#[tauri::command]
pub async fn dropped_file_read(
    dropped: State<'_, DroppedFiles>,
    path: PathBuf,
) -> Result<tauri::ipc::Response, String> {
    if !dropped.take(&path) {
        return Err("the file has to be dropped again".to_string());
    }
    let bytes = tauri::async_runtime::spawn_blocking(move || read_attachment(&path, MAX_BYTES))
        .await
        .map_err(|e| format!("the file could not be read: {e}"))??;
    Ok(tauri::ipc::Response::new(bytes))
}

fn is_attachable(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str()))
}

fn read_attachment(path: &Path, max: u64) -> Result<Vec<u8>, String> {
    let unreadable = |e: std::io::Error| format!("the file could not be read: {e}");

    // A link is judged by the file it points at: its own name is whatever
    // somebody called it, and the file behind it can be a private one.
    let is_link = std::fs::symlink_metadata(path).map_err(unreadable)?.file_type().is_symlink();
    let target = if is_link { path.canonicalize().map_err(unreadable)? } else { path.to_path_buf() };
    if !is_attachable(&target) {
        return Err("this kind of file cannot be attached".to_string());
    }

    let meta = std::fs::metadata(&target).map_err(unreadable)?;
    if !meta.is_file() {
        return Err("only files can be attached".to_string());
    }
    let too_large = || "the file is too large to attach".to_string();
    if meta.len() > max {
        return Err(too_large());
    }

    // Bounded again while reading: the file may still be growing.
    let mut bytes = Vec::new();
    std::fs::File::open(&target)
        .and_then(|file| file.take(max + 1).read_to_end(&mut bytes))
        .map_err(unreadable)?;
    if bytes.len() as u64 > max {
        return Err(too_large());
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn file(dir: &Path, name: &str, contents: &[u8]) -> PathBuf {
        let path = dir.join(name);
        std::fs::write(&path, contents).unwrap();
        path
    }

    #[test]
    fn only_a_dropped_file_can_be_read_and_only_once() {
        let dropped = DroppedFiles::default();
        let (a, b, key) = (Path::new("/x/a.png"), Path::new("/x/b.png"), Path::new("/x/id_rsa"));

        assert!(!dropped.take(a), "nothing was dropped yet");
        dropped.add(&[a.to_path_buf(), key.to_path_buf()]);
        assert!(!dropped.take(b), "never dropped");
        assert!(!dropped.take(Path::new("/x")), "the folder of a dropped file");
        assert!(!dropped.take(key), "nothing a composer takes");
        assert!(dropped.take(a));
        assert!(!dropped.take(a), "read a second time");
    }

    #[test]
    fn the_next_drop_leaves_what_the_last_one_has_not_read_yet() {
        let dropped = DroppedFiles::default();
        let (a, b) = (Path::new("/x/a.png"), Path::new("/x/b.png"));
        dropped.add(&[a.to_path_buf(), b.to_path_buf()]);
        assert!(dropped.take(a));

        // The same file can be dropped again before it was read.
        dropped.add(&[b.to_path_buf()]);
        assert!(dropped.take(b), "of the first drop");
        assert!(dropped.take(b), "of the second");
        assert!(!dropped.take(b));
    }

    #[test]
    fn only_the_last_few_drops_wait() {
        let dropped = DroppedFiles::default();
        let clip = |n: usize| PathBuf::from(format!("/x/{n}.mp4"));
        for n in 0..=MAX_DROPS {
            dropped.add(&[clip(n)]);
            dropped.add(&[PathBuf::from("/x/notes.txt")]);
        }
        assert!(!dropped.take(&clip(0)), "one too many");
        assert!((1..=MAX_DROPS).all(|n| dropped.take(&clip(n))));
    }

    #[test]
    fn reads_an_attachment_whatever_the_case_of_its_extension() {
        let dir = tempfile::tempdir().unwrap();
        let photo = file(dir.path(), "Photo.PNG", b"pixels");
        assert_eq!(read_attachment(&photo, MAX_BYTES).unwrap(), b"pixels");
    }

    #[test]
    fn refuses_what_a_composer_does_not_take() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["id_rsa", "secret.key", "notes.txt", "archive.png.zip", ".png"] {
            let path = file(dir.path(), name, b"private");
            assert!(read_attachment(&path, MAX_BYTES).is_err(), "{name}");
        }
        assert!(read_attachment(&dir.path().join("gone.png"), MAX_BYTES).is_err());
    }

    #[test]
    fn a_folder_is_not_a_file_whatever_it_is_called() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("holiday.png");
        std::fs::create_dir(&folder).unwrap();
        file(&folder, "inside.png", b"pixels");
        assert!(read_attachment(&folder, MAX_BYTES).is_err());
    }

    #[test]
    fn a_file_over_the_limit_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let clip = file(dir.path(), "clip.mp4", b"12345");
        assert_eq!(read_attachment(&clip, 5).unwrap(), b"12345");
        assert!(read_attachment(&clip, 4).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_link_is_judged_by_the_file_behind_it() {
        let dir = tempfile::tempdir().unwrap();
        let key = file(dir.path(), "id_rsa", b"private");
        let photo = file(dir.path(), "photo.jpg", b"pixels");

        let disguised = dir.path().join("cute.png");
        std::os::unix::fs::symlink(&key, &disguised).unwrap();
        assert!(read_attachment(&disguised, MAX_BYTES).is_err());

        let honest = dir.path().join("link.png");
        std::os::unix::fs::symlink(&photo, &honest).unwrap();
        assert_eq!(read_attachment(&honest, MAX_BYTES).unwrap(), b"pixels");
    }

    #[test]
    fn takes_the_same_kinds_of_file_as_the_page() {
        // A type the page takes and this refuses would fail for a dropped file
        // only, and nowhere else.
        let hook = include_str!("../../src/hooks/useFileUpload.ts");
        let table = hook
            .split_once("const EXT_TO_MIME: Record<string, string> = {")
            .and_then(|(_, rest)| rest.split_once("};"))
            .expect("useFileUpload.ts declares EXT_TO_MIME")
            .0;
        let page: BTreeSet<&str> = table
            .split(',')
            .filter_map(|entry| entry.split_once(':'))
            .map(|(ext, _)| ext.trim())
            .collect();
        assert_eq!(page, EXTENSIONS.iter().copied().collect::<BTreeSet<_>>());
        assert!(hook.contains("const MAX_FILE_SIZE = 100 * 1024 * 1024;"));
    }
}
