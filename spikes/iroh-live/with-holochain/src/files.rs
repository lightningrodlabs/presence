//! Saving a text file the page produced (log exports). The webview cannot do
//! it: Tauri refuses the page's navigation to the `data:` URL that a browser
//! download uses (field report 2026-12-09, "refusing navigation of window
//! main to data:text/json").
//!
//! The file goes into the user's download directory (the home directory if
//! there is none) under the page's name, never over an existing file.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};

/// The page's file name, if it is one plain file name: not empty, no path
/// separator, not `.` or `..`, no leading dot, no control character.
pub fn safe_file_name(name: &str) -> Option<&str> {
    let ok = !name.is_empty()
        && name.len() <= 200
        && !name.starts_with('.')
        && !name.contains(['/', '\\'])
        && !name.chars().any(char::is_control);
    ok.then_some(name)
}

/// The first of `name`, `stem (2).ext`, `stem (3).ext`, ... that `exists`
/// says is free in `dir`.
pub fn free_path(dir: &Path, name: &str, exists: impl Fn(&Path) -> bool) -> PathBuf {
    let first = dir.join(name);
    if !exists(&first) {
        return first;
    }
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    (2..)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !exists(p))
        .expect("an unbounded range has a free name")
}

/// Writes `text` to a new file and returns its full path.
#[tauri::command]
pub async fn save_text_file(app: AppHandle, filename: String, text: String) -> Result<String, String> {
    let name = safe_file_name(&filename).ok_or_else(|| format!("not a file name: {filename:?}"))?;
    let dir = app
        .path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|e| format!("no directory to save in: {e}"))?;
    let path = free_path(&dir, name, |p| p.exists());
    // create_new: never replace a file that appeared since free_path looked.
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| format!("could not create {}: {e}", path.display()))?;
    std::io::Write::write_all(&mut file, text.as_bytes())
        .map_err(|e| format!("could not write {}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn a_plain_name_is_kept_and_anything_with_a_path_is_refused() {
        assert_eq!(safe_file_name("Presence_logs.json"), Some("Presence_logs.json"));
        for bad in ["", ".", "..", ".hidden", "a/b.json", "../x.json", "a\\b", "a\nb"] {
            assert_eq!(safe_file_name(bad), None, "{bad:?}");
        }
        assert_eq!(safe_file_name(&"a".repeat(201)), None);
    }

    #[test]
    fn an_existing_file_is_never_chosen() {
        let dir = Path::new("/d");
        let taken: HashSet<PathBuf> =
            ["/d/logs.json", "/d/logs (2).json"].iter().map(PathBuf::from).collect();
        assert_eq!(free_path(dir, "new.json", |p| taken.contains(p)), PathBuf::from("/d/new.json"));
        assert_eq!(
            free_path(dir, "logs.json", |p| taken.contains(p)),
            PathBuf::from("/d/logs (3).json")
        );
        let noext: HashSet<PathBuf> = [PathBuf::from("/d/notes")].into();
        assert_eq!(free_path(dir, "notes", |p| noext.contains(p)), PathBuf::from("/d/notes (2)"));
    }
}
