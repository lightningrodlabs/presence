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

/// The most bytes `save_file` takes: the Hearth's file limit.
pub const MAX_SAVED_FILE_BYTES: usize = 100_000_000;
const MAX_NAME_BYTES: usize = 200;

/// A file name from another member as one plain file name: only what follows
/// the last path separator, without control and invisible direction
/// characters, without leading dots (no hidden file, no `..`), at most 200
/// bytes with its extension kept, and `file` where nothing is left.
pub fn clean_file_name(name: &str) -> String {
    let invisible = |c: char| {
        c.is_control()
            || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
    };
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base.chars().filter(|c| !invisible(*c)).collect();
    let cleaned = cleaned.trim().trim_start_matches('.').trim();
    if cleaned.is_empty() {
        return "file".to_string();
    }
    if cleaned.len() <= MAX_NAME_BYTES {
        return cleaned.to_string();
    }
    let ext = match cleaned.rfind('.') {
        Some(i) if cleaned.len() - i <= 21 => &cleaned[i..],
        _ => "",
    };
    let mut keep = MAX_NAME_BYTES - ext.len();
    while !cleaned.is_char_boundary(keep) {
        keep -= 1;
    }
    format!("{}{}", &cleaned[..keep], ext)
}

/// Undoes JavaScript's `encodeURIComponent`. `None` for a bad escape or
/// bytes that are not UTF-8.
pub fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = std::str::from_utf8(bytes.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn save_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .download_dir()
        .or_else(|_| app.path().home_dir())
        .map_err(|e| format!("no directory to save in: {e}"))
}

/// Writes `bytes` to a new file in `dir`, never over an existing one, and
/// returns its path.
fn write_new(dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let path = free_path(dir, name, |p| p.exists());
    // create_new: never replace a file that appeared since free_path looked.
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|e| format!("could not create {}: {e}", path.display()))?;
    std::io::Write::write_all(&mut file, bytes)
        .map_err(|e| format!("could not write {}: {e}", path.display()))?;
    Ok(path)
}

/// Writes `text` to a new file and returns its full path.
#[tauri::command]
pub async fn save_text_file(app: AppHandle, filename: String, text: String) -> Result<String, String> {
    let name = safe_file_name(&filename).ok_or_else(|| format!("not a file name: {filename:?}"))?;
    let path = write_new(&save_dir(&app)?, name, text.as_bytes())?;
    Ok(path.display().to_string())
}

/// Saves a file a member sent. The body is the file's bytes, raw (not JSON),
/// and the header `x-file-name` the percent-encoded name. The name comes from
/// another member, so it is cleaned here whatever the page did (`clean_file_name`)
/// and the file goes into the download directory under it, never over an
/// existing file. Returns the path.
#[tauri::command]
pub async fn save_file(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("the file must be sent as raw bytes".to_string());
    };
    if bytes.len() > MAX_SAVED_FILE_BYTES {
        return Err("the file is too large".to_string());
    }
    let encoded = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| "no file name".to_string())?;
    let name = clean_file_name(&percent_decode(encoded).ok_or_else(|| "bad file name".to_string())?);
    let path = write_new(&save_dir(&app)?, &name, bytes)?;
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
    fn a_name_from_another_member_is_cleaned_to_one_plain_name() {
        assert_eq!(clean_file_name("plan.pdf"), "plan.pdf");
        assert_eq!(clean_file_name("../../etc/passwd"), "passwd");
        assert_eq!(clean_file_name("C:\\Users\\x\\evil.exe"), "evil.exe");
        assert_eq!(clean_file_name("a/b/"), "file");
        assert_eq!(clean_file_name(".."), "file");
        assert_eq!(clean_file_name("..."), "file");
        assert_eq!(clean_file_name(".bashrc"), "bashrc");
        assert_eq!(clean_file_name(""), "file");
        assert_eq!(clean_file_name("  \n "), "file");
        assert_eq!(clean_file_name("a\u{0}b\nc.txt"), "abc.txt");
        assert_eq!(clean_file_name("gpj.\u{202E}exe"), "gpj.exe");
        let long = format!("{}.pdf", "a".repeat(300));
        let cleaned = clean_file_name(&long);
        assert_eq!(cleaned.len(), 200);
        assert!(cleaned.ends_with(".pdf"));
        // A cut never splits a character.
        assert!(clean_file_name(&"é".repeat(150)).len() <= 200);
        // Whatever comes in, the result is a name `safe_file_name` accepts.
        for input in ["../x", "a\\b", ".", "\u{7}", "x\u{200B}", "é/ü"] {
            let cleaned = clean_file_name(input);
            assert_eq!(safe_file_name(&cleaned), Some(cleaned.as_str()), "{input:?}");
        }
    }

    #[test]
    fn the_name_header_decodes_what_encode_uri_component_made() {
        assert_eq!(percent_decode("a%20b%2F%C3%A9.bin").as_deref(), Some("a b/é.bin"));
        assert_eq!(percent_decode("plain.txt").as_deref(), Some("plain.txt"));
        assert_eq!(percent_decode("%"), None);
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("%FF"), None);
    }

    #[test]
    fn write_new_never_replaces_a_file() {
        let dir = std::env::temp_dir().join(format!("presence-files-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = write_new(&dir, "a.bin", b"one").unwrap();
        let second = write_new(&dir, "a.bin", b"two").unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read(&first).unwrap(), b"one");
        assert_eq!(std::fs::read(&second).unwrap(), b"two");
        assert!(second.starts_with(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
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
