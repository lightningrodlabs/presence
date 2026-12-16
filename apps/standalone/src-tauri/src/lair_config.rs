//! Keeps the in-process lair keystore's config pointing at this launch's data
//! directory.
//!
//! Holochain writes `lair-keystore-config.yaml` once, with the absolute path of
//! its `storeFile`, and reads it back verbatim on every later start
//! (`holochain_keystore::lair_keystore::spawn_lair_keystore_in_proc`, Moss
//! Holochain fork tag `holochain-0.7.2-mdns.17`). iOS does not keep an app's
//! data container at one path: a reinstall or an update can move it, and the
//! simulator moved it on every `simctl install` (observed 2026-12-16). The
//! saved path then names a directory that no longer exists, lair fails with
//! `NotFound`, the conductor never starts, and no window is ever built.
//!
//! The config cannot be deleted and rewritten, because it also holds the salts
//! that unlock the store. So the `storeFile` line alone is repointed at
//! `<holochain_dir>/store_file`, where a fresh config puts it
//! (`LairServerConfigInner::new`). `connectionUrl` is left alone: the in-process
//! keystore binds no socket.

use std::path::Path;

pub const LAIR_CONFIG_FILE: &str = "lair-keystore-config.yaml";
const STORE_FILE: &str = "store_file";
const STORE_FILE_KEY: &str = "storeFile:";

/// The config text with its `storeFile` pointing at `store_file`, or `None`
/// when it already does or has no `storeFile` line.
pub fn repoint_store_file(config: &str, store_file: &Path) -> Option<String> {
    let wanted = yaml_double_quoted(&store_file.to_string_lossy());
    let mut changed = false;
    let mut found = false;
    let lines: Vec<String> = config
        .lines()
        .map(|line| {
            if !line.starts_with(STORE_FILE_KEY) {
                return line.to_string();
            }
            found = true;
            let current = line[STORE_FILE_KEY.len()..].trim();
            if unquote(current) == store_file.to_string_lossy() {
                return line.to_string();
            }
            changed = true;
            format!("{STORE_FILE_KEY} {wanted}")
        })
        .collect();
    if !found || !changed {
        return None;
    }
    let mut out = lines.join("\n");
    if config.ends_with('\n') {
        out.push('\n');
    }
    Some(out)
}

/// Repoints the config in `holochain_dir`, if there is one and it names
/// another store path. Returns the path it replaced, for the log.
pub fn repoint_in(holochain_dir: &Path) -> std::io::Result<Option<String>> {
    let config_path = holochain_dir.join(LAIR_CONFIG_FILE);
    let config = match std::fs::read_to_string(&config_path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let Some(updated) = repoint_store_file(&config, &holochain_dir.join(STORE_FILE)) else {
        return Ok(None);
    };
    let previous = config
        .lines()
        .find(|l| l.starts_with(STORE_FILE_KEY))
        .map(|l| unquote(l[STORE_FILE_KEY.len()..].trim()))
        .unwrap_or_default();
    let tmp = config_path.with_extension("yaml.tmp");
    std::fs::write(&tmp, updated)?;
    std::fs::rename(&tmp, &config_path)?;
    Ok(Some(previous))
}

fn yaml_double_quoted(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn unquote(s: &str) -> String {
    if let Some(inner) = s.strip_prefix('"').and_then(|r| r.strip_suffix('"')) {
        inner.replace("\\\"", "\"").replace("\\\\", "\\")
    } else if let Some(inner) = s.strip_prefix('\'').and_then(|r| r.strip_suffix('\'')) {
        inner.replace("''", "'")
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const OLD: &str = "/Sim/Application/9BD1/Library/Application Support/presence/holochain";
    const NEW: &str = "/Sim/Application/F4A4/Library/Application Support/presence/holochain";

    fn config(store: &str) -> String {
        format!(
            "connectionUrl: unix://{OLD}/socket?k=abc\n# The sqlcipher store file for persisting secrets\nstoreFile: {store}\nruntimeSecretsSalt: AAAA\n"
        )
    }

    #[test]
    fn a_moved_container_gets_its_store_file_repointed_and_nothing_else_changes() {
        let store = PathBuf::from(NEW).join("store_file");
        let out = repoint_store_file(&config(&format!("{OLD}/store_file")), &store).unwrap();
        assert_eq!(
            out,
            format!(
                "connectionUrl: unix://{OLD}/socket?k=abc\n# The sqlcipher store file for persisting secrets\nstoreFile: \"{NEW}/store_file\"\nruntimeSecretsSalt: AAAA\n"
            )
        );
    }

    #[test]
    fn a_config_already_at_this_path_is_left_alone_quoted_or_not() {
        let store = PathBuf::from(NEW).join("store_file");
        assert_eq!(repoint_store_file(&config(&format!("{NEW}/store_file")), &store), None);
        assert_eq!(repoint_store_file(&config(&format!("\"{NEW}/store_file\"")), &store), None);
    }

    #[test]
    fn a_config_with_no_store_file_line_is_left_alone() {
        let store = PathBuf::from(NEW).join("store_file");
        assert_eq!(repoint_store_file("connectionUrl: x\n", &store), None);
    }

    #[test]
    fn repoint_in_rewrites_the_file_and_reports_the_old_path() {
        let dir = std::env::temp_dir().join(format!("lair-config-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(LAIR_CONFIG_FILE), config(&format!("{OLD}/store_file"))).unwrap();
        let previous = repoint_in(&dir).unwrap();
        assert_eq!(previous.as_deref(), Some(&*format!("{OLD}/store_file")));
        let text = std::fs::read_to_string(dir.join(LAIR_CONFIG_FILE)).unwrap();
        assert!(text.contains(&format!("storeFile: \"{}\"", dir.join("store_file").display())));
        assert_eq!(repoint_in(&dir).unwrap(), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn no_config_yet_is_not_an_error() {
        let dir = std::env::temp_dir().join("lair-config-test-absent-dir");
        assert_eq!(repoint_in(&dir).unwrap(), None);
    }
}
