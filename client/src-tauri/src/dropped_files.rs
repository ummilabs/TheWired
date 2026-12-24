//! Files dropped on the window.
//!
//! A drop gives the page the paths of the files, and the composer they were
//! dropped on needs their bytes. This is the only way the page can read a file
//! by its path, so naming a path is not enough: it must be one the operating
//! system has just reported to this process as dropped. Each can be read once,
//! the next drop replaces what is left of the last one, and only the kinds of
//! file a composer takes are read. A dropped folder opens nothing.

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

/// Files of the latest drop that have not been read yet.
#[derive(Default)]
pub struct DroppedFiles(Mutex<Vec<PathBuf>>);

impl DroppedFiles {
    fn paths(&self) -> MutexGuard<'_, Vec<PathBuf>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn replace(&self, dropped: &[PathBuf]) {
        *self.paths() = dropped.to_vec();
    }

    /// Whether `path` was waiting to be read. It no longer is afterwards.
    fn take(&self, path: &Path) -> bool {
        let mut paths = self.paths();
        match paths.iter().position(|p| p == path) {
            Some(at) => {
                paths.swap_remove(at);
                true
            }
            None => false,
        }
    }
}

/// Remembers what was dropped. The page hears of the same drop, but its command
/// is handled only after this has run: both happen on the main thread, in order.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
        window.state::<DroppedFiles>().replace(paths);
    }
}

/// The bytes of a file that was just dropped on the window.
#[tauri::command]
pub async fn dropped_file_read(
    dropped: State<'_, DroppedFiles>,
    path: PathBuf,
) -> Result<tauri::ipc::Response, String> {
    if !dropped.take(&path) {
        return Err("this file was not just dropped on the window".to_string());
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
    fn only_a_file_of_the_latest_drop_can_be_read_and_only_once() {
        let dropped = DroppedFiles::default();
        let (a, b, c) = (PathBuf::from("/x/a.png"), PathBuf::from("/x/b.png"), PathBuf::from("/x/c.png"));

        assert!(!dropped.take(&a), "nothing was dropped yet");
        dropped.replace(&[a.clone(), b.clone()]);
        assert!(!dropped.take(&c), "never dropped");
        assert!(!dropped.take(Path::new("/x")), "the folder of a dropped file");
        assert!(dropped.take(&a));
        assert!(!dropped.take(&a), "read a second time");

        dropped.replace(std::slice::from_ref(&c));
        assert!(!dropped.take(&b), "left over from an earlier drop");
        assert!(dropped.take(&c));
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
