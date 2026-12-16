//! Saving a text file the page produced (log exports). The webview cannot do
//! it: Tauri refuses the page's navigation to the `data:` URL that a browser
//! download uses (field report 2026-12-09, "refusing navigation of window
//! main to data:text/json").
//!
//! A text file goes into the user's download directory (the home directory
//! if there is none) under the page's name, never over an existing file. A
//! file a member sent goes where the user's save dialog says (`save_file`).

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

/// Device names Windows will not let a file have, with or without an extension.
fn is_reserved_device_name(stem: &str) -> bool {
    let lower = stem.trim_end().to_ascii_lowercase();
    matches!(lower.as_str(), "con" | "prn" | "aux" | "nul")
        || ((lower.starts_with("com") || lower.starts_with("lpt"))
            && lower.len() == 4
            && matches!(lower.as_bytes()[3], b'1'..=b'9'))
}

fn is_edge(c: char) -> bool {
    c == '.' || c.is_whitespace()
}

/// A file name from another member as one plain file name, the same on every
/// platform: only what follows the last path separator; no control or
/// invisible direction characters; the characters Windows forbids
/// (`<>:"|?*`, which also stop a drive prefix like `C:` and an alternate data
/// stream) replaced by `_`; no leading dots or spaces (no hidden file, no
/// `..`) and no trailing ones (Windows drops them); a reserved device name
/// prefixed with `_`; at most 200 bytes, cut between characters, with an
/// extension of up to 20 bytes kept; `file` where nothing is left.
///
/// The page cleans the name first (`cleanFileName` in
/// `ui/src/hearth/hearth-attachment.ts`, which caps at the same 200 bytes;
/// both are held to one table of cases). The two differ in what they remove
/// as invisible: the page removes every Unicode format character and lone
/// surrogates, this one only the control characters and the direction and
/// zero-width ones listed here. This one removes nothing more from a name the
/// page cleaned, so the name the page shows is the name saved.
pub fn clean_file_name(name: &str) -> String {
    let invisible = |c: char| {
        c.is_control()
            || matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
    };
    let base = name.rsplit(['/', '\\']).next().unwrap_or("");
    let replaced: String = base
        .chars()
        .filter(|c| !invisible(*c))
        .map(|c| if matches!(c, '<' | '>' | ':' | '"' | '|' | '?' | '*') { '_' } else { c })
        .collect();
    let mut cleaned = replaced.trim_matches(is_edge).to_string();
    if cleaned.is_empty() {
        return "file".to_string();
    }
    if is_reserved_device_name(cleaned.split('.').next().unwrap_or("")) {
        cleaned.insert(0, '_');
    }
    if cleaned.len() <= MAX_NAME_BYTES {
        return cleaned;
    }
    let ext = match cleaned.rfind('.') {
        Some(i) if cleaned.len() - i <= 21 => cleaned[i..].to_string(),
        _ => String::new(),
    };
    let mut keep = MAX_NAME_BYTES - ext.len();
    while !cleaned.is_char_boundary(keep) {
        keep -= 1;
    }
    let cut = format!("{}{}", cleaned[..keep].trim_end_matches(is_edge), ext);
    if cut.is_empty() { "file".to_string() } else { cut }
}

/// Undoes JavaScript's `encodeURIComponent`. `None` for a bad escape or
/// bytes that are not UTF-8.
// Only `save_file` reads it, and that command refuses on Android and iOS.
#[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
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
    // Containment does not rest on the cleaner alone: whatever `name` was, the
    // file lands directly in `dir`.
    if path.parent() != Some(dir) {
        return Err(format!("not a file name: {name:?}"));
    }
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

/// Whether `save_file` can save here: false on Android and iOS (see there).
#[tauri::command]
pub fn can_save_files() -> bool {
    save_files_supported()
}

fn save_files_supported() -> bool {
    !cfg!(any(target_os = "android", target_os = "ios"))
}

/// Saves a file a member sent. The body is the file's bytes, raw (not JSON),
/// and the header `x-file-name` the percent-encoded name. The name comes from
/// another member, so it is cleaned here whatever the page did
/// (`clean_file_name`) and is only the save dialog's suggestion: the user
/// picks the place and the name, and the dialog asks before it replaces a
/// file. Returns the path, or `None` when the user closed the dialog.
///
/// On Android and iOS this command refuses: Android passes no raw IPC body
/// (tauri's `InvokeBody::Raw` is desktop-only), there is no save dialog,
/// and the download directory a mobile app can write is its own private
/// one. The page asks `can_save_files` first and offers no save there.
#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<Option<String>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, request);
        Err("saving a file is not supported on this platform".to_string())
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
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
        use tauri_plugin_dialog::DialogExt;
        // An async command runs off the main thread, where the blocking dialog is allowed.
        let Some(picked) = app
            .dialog()
            .file()
            .set_directory(save_dir(&app)?)
            .set_file_name(&name)
            .blocking_save_file()
        else {
            return Ok(None);
        };
        let path = picked
            .into_path()
            .map_err(|e| format!("not a place to save in: {e}"))?;
        std::fs::write(&path, bytes).map_err(|e| format!("could not write {}: {e}", path.display()))?;
        Ok(Some(path.display().to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn a_desktop_build_can_save_files() {
        assert!(save_files_supported());
    }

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
        // The same table is in `hearth-attachment.test.ts`: for these names the name shown is the name saved.
        let emoji_cut = (format!("{}\u{1F600}\u{1F600}", "a".repeat(199)), "a".repeat(199));
        let accents = ("\u{e9}".repeat(150), "\u{e9}".repeat(100));
        let accents_ext = (
            format!("{}{}.pdf", "x".repeat(190), "\u{e9}".repeat(10)),
            format!("{}{}.pdf", "x".repeat(190), "\u{e9}".repeat(3)),
        );
        let table = [
            ("plan.pdf", "plan.pdf"),
            ("../../etc/passwd", "passwd"),
            ("C:\\Users\\x\\evil.exe", "evil.exe"),
            ("C:evil.exe", "C_evil.exe"),
            ("a.txt:s", "a.txt_s"),
            ("a<b>c\"d|e?f*g.txt", "a_b_c_d_e_f_g.txt"),
            ("CON", "_CON"),
            ("nul.txt", "_nul.txt"),
            ("COM1.log", "_COM1.log"),
            ("Lpt9", "_Lpt9"),
            ("CON .txt", "_CON .txt"),
            ("console.txt", "console.txt"),
            ("name. . .", "name"),
            ("name  ", "name"),
            (".bashrc", "bashrc"),
            ("..", "file"),
            ("", "file"),
            ("a/b/", "file"),
            // The cap is 200 bytes of UTF-8, cut between characters.
            (emoji_cut.0.as_str(), emoji_cut.1.as_str()),
            (accents.0.as_str(), accents.1.as_str()),
            (accents_ext.0.as_str(), accents_ext.1.as_str()),
        ];
        for (input, expected) in table {
            assert_eq!(clean_file_name(input), expected, "{input:?}");
        }
        assert_eq!(clean_file_name("  \n "), "file");
        assert_eq!(clean_file_name("a\u{0}b\nc.txt"), "abc.txt");
        assert_eq!(clean_file_name("gpj.\u{202E}exe"), "gpj.exe");
        let long = format!("{}.pdf", "a".repeat(300));
        let cleaned = clean_file_name(&long);
        assert_eq!(cleaned.len(), 200);
        assert!(cleaned.ends_with(".pdf"));
        // A cut never splits a character.
        assert!(clean_file_name(&"é".repeat(150)).len() <= 200);
        // Whatever comes in, the result is a name `safe_file_name` accepts and no path can come from it.
        for input in ["../x", "a\\b", ".", "\u{7}", "x\u{200B}", "é/ü", "C:evil.exe", "a. . .", "CON"] {
            let cleaned = clean_file_name(input);
            assert_eq!(safe_file_name(&cleaned), Some(cleaned.as_str()), "{input:?}");
            assert_eq!(Path::new(&cleaned).components().count(), 1, "{input:?}");
        }
    }

    #[test]
    fn a_name_that_would_leave_the_directory_is_refused_by_write_new() {
        let dir = std::env::temp_dir().join(format!("presence-contain-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for bad in ["../escape.bin", "sub/x.bin", "/abs.bin"] {
            assert!(write_new(&dir, bad, b"x").is_err(), "{bad:?}");
        }
        assert!(!dir.parent().unwrap().join("escape.bin").exists());
        assert!(std::fs::read_dir(&dir).unwrap().next().is_none());
        std::fs::remove_dir_all(&dir).unwrap();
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
