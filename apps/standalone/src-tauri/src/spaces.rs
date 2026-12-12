//! Spaces: one install of the Presence happ per network seed.
//!
//! A space is an installed app whose id starts with [`SPACE_APP_ID_PREFIX`],
//! installed from the bundled happ with the space's network seed. The
//! conductor is the authority for which spaces exist, their DNA hash and their
//! seed (the provisioned cell's DNA modifiers); the one thing it does not keep
//! is the name the user gave the space, which lives in [`SPACE_NAMES_FILE`]
//! beside the user network configuration file. Names are display only: a space
//! with no stored name shows its app id.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use holochain::conductor::api::{AppInfo, CellInfo, ProvisionedCell};
use holochain::prelude::{AppBundleSource, AppStatus, DnaHashB64, InstallAppPayload};
use serde::Serialize;
use tauri::{AppHandle, Manager};
use tauri_plugin_holochain::{HolochainExt, Runtime};

/// The Presence happ, built by `npm run build:happ`. A release build bundles the
/// happ `npm run release:check` passed (docs/RELEASING.md).
const HAPP_BUNDLE: &[u8] = include_bytes!("../../../../workdir/presence.happ");

/// Installed apps whose id starts with this are Presence spaces.
pub const SPACE_APP_ID_PREFIX: &str = "presence-";

/// The space-name file, in the directory of the user network configuration file.
const SPACE_NAMES_FILE: &str = "spaces.json";

/// The window the app opens at startup and binds to a space.
pub const MAIN_WINDOW: &str = "main";

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Space {
    pub app_id: String,
    pub name: String,
    /// DnaHashB64 of the provisioned cell.
    pub dna_hash: String,
    pub seed: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "reason")]
pub enum JoinError {
    /// The happ installed with this seed has a different DNA hash than the
    /// share code named. The install has been removed.
    HappMismatch { installed: String, expected: String },
    /// The install, or enabling it, failed.
    Install { detail: String },
}

/// Whether a join may keep the install it made. `None` is "create a new
/// space": there is no hash to compare against.
pub fn join_outcome(installed_dna_hash: &str, expected: Option<&str>) -> Result<(), JoinError> {
    match expected {
        None => Ok(()),
        Some(expected) if installed_dna_hash == expected => Ok(()),
        Some(expected) => Err(JoinError::HappMismatch {
            installed: installed_dna_hash.to_string(),
            expected: expected.to_string(),
        }),
    }
}

/// What the conductor already holds under a space's app id.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct InstalledSpace<'a> {
    pub dna_hash: &'a str,
    pub enabled: bool,
}

/// What `join_space` does with the app id it was given.
#[derive(Clone, Debug, PartialEq)]
pub enum JoinPlan {
    /// Nothing is installed under the id: install, compare, enable.
    Install,
    /// An install with another DNA hash holds the id. This call did not make
    /// it, so it is kept.
    Refuse(JoinError),
    /// The matching install is not enabled, as when the app stopped between
    /// an earlier join's install and enable.
    Enable,
    /// The matching install is enabled: the join is already done.
    UseExisting,
}

pub fn plan_join(existing: Option<InstalledSpace>, expected: Option<&str>) -> JoinPlan {
    match existing {
        None => JoinPlan::Install,
        Some(installed) => match join_outcome(installed.dna_hash, expected) {
            Err(mismatch) => JoinPlan::Refuse(mismatch),
            Ok(()) if installed.enabled => JoinPlan::UseExisting,
            Ok(()) => JoinPlan::Enable,
        },
    }
}

/// What `open_space` does before it binds the window to a space.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum OpenPlan {
    /// Nothing is installed under the id.
    Missing,
    /// The install is not enabled, as when the app stopped between a join's
    /// install and enable: enable it, then bind.
    EnableThenBind,
    Bind,
}

/// `installed_enabled` is `None` when nothing is installed under the id,
/// else whether the install is enabled.
pub fn plan_open(installed_enabled: Option<bool>) -> OpenPlan {
    match installed_enabled {
        None => OpenPlan::Missing,
        Some(false) => OpenPlan::EnableThenBind,
        Some(true) => OpenPlan::Bind,
    }
}

pub fn is_space_app_id(app_id: &str) -> bool {
    app_id.starts_with(SPACE_APP_ID_PREFIX)
}

/// Space names by app id.
pub type SpaceNames = BTreeMap<String, String>;

/// The names in a names file's contents; `None` is a missing file.
pub fn parse_space_names(contents: Option<&str>) -> Result<SpaceNames, String> {
    match contents {
        None => Ok(SpaceNames::new()),
        Some(text) => serde_json::from_str(text).map_err(|e| e.to_string()),
    }
}

pub fn render_space_names(names: &SpaceNames) -> String {
    serde_json::to_string_pretty(names).expect("a string map always serializes")
}

pub fn with_space_name(mut names: SpaceNames, app_id: &str, name: &str) -> SpaceNames {
    names.insert(app_id.to_string(), name.to_string());
    names
}

pub fn without_space_name(mut names: SpaceNames, app_id: &str) -> SpaceNames {
    names.remove(app_id);
    names
}

/// The name a space shows: its stored name, else its app id.
pub fn space_display_name(names: &SpaceNames, app_id: &str) -> String {
    names.get(app_id).cloned().unwrap_or_else(|| app_id.to_string())
}

/// The space-name file, managed as Tauri state. The mutex serializes the
/// read-modify-write of concurrent joins and removals.
pub struct SpaceNamesFile {
    path: PathBuf,
    lock: Mutex<()>,
}

impl SpaceNamesFile {
    pub fn beside(user_network_config: &Path) -> Self {
        Self {
            path: user_network_config.with_file_name(SPACE_NAMES_FILE),
            lock: Mutex::new(()),
        }
    }

    /// The stored names. A file that cannot be parsed reads as no names (they
    /// are display only) and is replaced at the next write.
    fn read(&self) -> SpaceNames {
        let contents = std::fs::read_to_string(&self.path).ok();
        parse_space_names(contents.as_deref()).unwrap_or_else(|e| {
            log::warn!("ignoring unreadable space names {}: {e}", self.path.display());
            SpaceNames::new()
        })
    }

    fn update(&self, change: impl FnOnce(SpaceNames) -> SpaceNames) -> Result<(), String> {
        let _guard = self.lock.lock().unwrap();
        let next = change(self.read());
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        write_replacing(&self.path, &render_space_names(&next)).map_err(|e| e.to_string())
    }
}

/// The temporary file `write_replacing` writes first: in the same directory
/// as `path`, so the rename that follows stays on one file system.
fn temporary_beside(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".tmp");
    path.with_file_name(name)
}

/// Replace `path` with `contents` by writing a temporary beside it and
/// renaming that over it, so a crash mid-write leaves the old file whole
/// (a rename within one directory is atomic) and a reader never sees half
/// a file.
fn write_replacing(path: &Path, contents: &str) -> std::io::Result<()> {
    let temporary = temporary_beside(path);
    std::fs::write(&temporary, contents)?;
    std::fs::rename(&temporary, path)
}

fn provisioned_cell(app: &AppInfo) -> Option<&ProvisionedCell> {
    app.cell_info.values().flatten().find_map(|cell| match cell {
        CellInfo::Provisioned(cell) => Some(cell),
        _ => None,
    })
}

fn dna_hash_of(cell: &ProvisionedCell) -> String {
    DnaHashB64::from(cell.cell_id.dna_hash().clone()).to_string()
}

fn space_of(app: &AppInfo, names: &SpaceNames) -> Option<Space> {
    let cell = provisioned_cell(app)?;
    Some(Space {
        app_id: app.installed_app_id.clone(),
        name: space_display_name(names, &app.installed_app_id),
        dna_hash: dna_hash_of(cell),
        seed: cell.dna_modifiers.network_seed.clone(),
    })
}

fn runtime_of(app: &AppHandle) -> Result<Runtime, String> {
    app.holochain()
        .and_then(|plugin| plugin.try_runtime())
        .map_err(|e| e.to_string())
}

fn install_error(e: impl std::fmt::Display) -> JoinError {
    JoinError::Install {
        detail: e.to_string(),
    }
}

/// Remove an install a join will not keep. A failure is logged: the join's
/// own error is the one the caller needs.
async fn discard_install(runtime: &Runtime, app_id: &str) {
    if let Err(e) = runtime.uninstall_app(app_id.to_string()).await {
        log::error!("could not uninstall {app_id} after a failed join: {e}");
    }
}

#[tauri::command]
pub async fn list_spaces(app: AppHandle) -> Result<Vec<Space>, String> {
    let runtime = runtime_of(&app)?;
    let names = app.state::<SpaceNamesFile>().read();
    let apps = runtime.list_apps().await.map_err(|e| e.to_string())?;
    Ok(apps
        .iter()
        .filter(|info| is_space_app_id(&info.installed_app_id))
        .filter_map(|info| space_of(info, &names))
        .collect())
}

#[tauri::command]
pub async fn join_space(
    app: AppHandle,
    app_id: String,
    seed: String,
    // `None` creates a new space (no comparison).
    expected_dna_hash: Option<String>,
    name: String,
) -> Result<Space, JoinError> {
    if !is_space_app_id(&app_id) {
        return Err(install_error(format!(
            "a space's app id starts with {SPACE_APP_ID_PREFIX}: {app_id}"
        )));
    }
    let runtime = runtime_of(&app).map_err(install_error)?;
    let existing = runtime
        .list_apps()
        .await
        .map_err(install_error)?
        .into_iter()
        .find(|info| info.installed_app_id == app_id);

    let mut space = match existing {
        None => install_space(&runtime, &app_id, seed, expected_dna_hash.as_deref()).await?,
        Some(info) => {
            let Some(space) = space_of(&info, &SpaceNames::new()) else {
                return Err(install_error(format!("{app_id} has no provisioned cell")));
            };
            let installed = InstalledSpace {
                dna_hash: &space.dna_hash,
                enabled: matches!(info.status, AppStatus::Enabled),
            };
            match plan_join(Some(installed), expected_dna_hash.as_deref()) {
                JoinPlan::Refuse(mismatch) => return Err(mismatch),
                JoinPlan::Enable => {
                    runtime
                        .enable_app(app_id.clone())
                        .await
                        .map_err(install_error)?;
                }
                JoinPlan::UseExisting => {}
                JoinPlan::Install => unreachable!("plan_join installs only when nothing is installed"),
            }
            space
        }
    };

    // The space exists from here on: a name that cannot be stored shows as
    // the app id, which is not a reason to fail the join.
    match app
        .state::<SpaceNamesFile>()
        .update(|names| with_space_name(names, &app_id, &name))
    {
        Ok(()) => space.name = name,
        Err(e) => log::warn!("could not store the name of space {app_id}: {e}"),
    }
    Ok(space)
}

/// Install a new space, keeping the install only if it matches `expected`
/// (`None`: a new space, nothing to compare) and enables.
async fn install_space(
    runtime: &Runtime,
    app_id: &str,
    seed: String,
    expected: Option<&str>,
) -> Result<Space, JoinError> {
    let info = runtime
        .install_app(InstallAppPayload {
            source: AppBundleSource::Bytes(HAPP_BUNDLE.to_vec().into()),
            agent_key: None,
            installed_app_id: Some(app_id.to_string()),
            network_seed: Some(seed),
            roles_settings: None,
            ignore_genesis_failure: false,
            restore_from_dht: false,
        })
        .await
        .map_err(install_error)?;

    // Compared before the app is enabled, so a mismatched install never joins
    // the network.
    let Some(space) = space_of(&info, &SpaceNames::new()) else {
        discard_install(runtime, app_id).await;
        return Err(install_error("the installed app has no provisioned cell"));
    };
    if let Err(mismatch) = join_outcome(&space.dna_hash, expected) {
        discard_install(runtime, app_id).await;
        return Err(mismatch);
    }
    if let Err(e) = runtime.enable_app(app_id.to_string()).await {
        discard_install(runtime, app_id).await;
        return Err(install_error(e));
    }
    Ok(space)
}

/// Bind the main window to a space, or with `None` unbind it (the home screen).
/// A space whose install is not enabled is enabled first (`plan_open`).
#[tauri::command]
pub async fn open_space(app: AppHandle, app_id: Option<String>) -> Result<(), String> {
    let plugin = app.holochain().map_err(|e| e.to_string())?;
    if let Some(id) = &app_id {
        if !is_space_app_id(id) {
            return Err(format!("not a space: {id}"));
        }
        let runtime = plugin.try_runtime().map_err(|e| e.to_string())?;
        let installed_enabled = runtime
            .list_apps()
            .await
            .map_err(|e| e.to_string())?
            .into_iter()
            .find(|info| &info.installed_app_id == id)
            .map(|info| matches!(info.status, AppStatus::Enabled));
        match plan_open(installed_enabled) {
            OpenPlan::Missing => return Err(format!("no space is installed as {id}")),
            OpenPlan::EnableThenBind => {
                runtime.enable_app(id.clone()).await.map_err(|e| e.to_string())?;
            }
            OpenPlan::Bind => {}
        }
    }
    plugin
        .rebind_window(MAIN_WINDOW, app_id)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn remove_space(app: AppHandle, app_id: String) -> Result<(), String> {
    if !is_space_app_id(&app_id) {
        return Err(format!("not a space: {app_id}"));
    }
    let plugin = app.holochain().map_err(|e| e.to_string())?;
    // A window left bound to the uninstalled app would route its requests to
    // an app that no longer exists.
    if plugin.bound_app(MAIN_WINDOW).as_deref() == Some(app_id.as_str()) {
        plugin
            .rebind_window(MAIN_WINDOW, None)
            .await
            .map_err(|e| e.to_string())?;
    }
    let runtime = plugin.try_runtime().map_err(|e| e.to_string())?;
    runtime
        .uninstall_app(app_id.clone())
        .await
        .map_err(|e| e.to_string())?;
    // The space is gone; a name left behind is never listed.
    if let Err(e) = app
        .state::<SpaceNamesFile>()
        .update(|names| without_space_name(names, &app_id))
    {
        log::warn!("could not remove the name of space {app_id}: {e}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_outcome_table() {
        let rows: Vec<(&str, Option<&str>, Result<(), JoinError>)> = vec![
            ("uhC0kA", Some("uhC0kA"), Ok(())),
            (
                "uhC0kA",
                Some("uhC0kB"),
                Err(JoinError::HappMismatch {
                    installed: "uhC0kA".into(),
                    expected: "uhC0kB".into(),
                }),
            ),
            // No expected hash is "create a new space": nothing to compare.
            ("anything", None, Ok(())),
            // An empty expected hash is a hash like any other, not "create".
            (
                "uhC0kA",
                Some(""),
                Err(JoinError::HappMismatch {
                    installed: "uhC0kA".into(),
                    expected: "".into(),
                }),
            ),
        ];
        for (installed, expected, want) in rows {
            assert_eq!(join_outcome(installed, expected), want, "{installed} vs {expected:?}");
        }
    }

    #[test]
    fn plan_join_table() {
        let enabled = |dna_hash| Some(InstalledSpace { dna_hash, enabled: true });
        let disabled = |dna_hash| Some(InstalledSpace { dna_hash, enabled: false });
        let mismatch = JoinPlan::Refuse(JoinError::HappMismatch {
            installed: "uhC0kA".into(),
            expected: "uhC0kB".into(),
        });
        let rows: Vec<(Option<InstalledSpace>, Option<&str>, JoinPlan)> = vec![
            (None, Some("uhC0kA"), JoinPlan::Install),
            (None, None, JoinPlan::Install),
            (enabled("uhC0kA"), Some("uhC0kA"), JoinPlan::UseExisting),
            (disabled("uhC0kA"), Some("uhC0kA"), JoinPlan::Enable),
            (enabled("uhC0kA"), Some("uhC0kB"), mismatch.clone()),
            // A mismatch is refused whether or not the install is enabled.
            (disabled("uhC0kA"), Some("uhC0kB"), mismatch),
            // Creating a space under an id already installed reuses it.
            (enabled("uhC0kA"), None, JoinPlan::UseExisting),
            (disabled("uhC0kA"), None, JoinPlan::Enable),
        ];
        for (existing, expected, want) in rows {
            assert_eq!(plan_join(existing, expected), want, "{existing:?} vs {expected:?}");
        }
    }

    #[test]
    fn plan_open_table() {
        let rows = [
            (None, OpenPlan::Missing),
            (Some(false), OpenPlan::EnableThenBind),
            (Some(true), OpenPlan::Bind),
        ];
        for (installed_enabled, want) in rows {
            assert_eq!(plan_open(installed_enabled), want, "{installed_enabled:?}");
        }
    }

    #[test]
    fn join_error_serializes_tagged_by_reason() {
        let mismatch = JoinError::HappMismatch {
            installed: "a".into(),
            expected: "b".into(),
        };
        assert_eq!(
            serde_json::to_value(&mismatch).unwrap(),
            serde_json::json!({ "reason": "HappMismatch", "installed": "a", "expected": "b" })
        );
        let install = JoinError::Install { detail: "d".into() };
        assert_eq!(
            serde_json::to_value(&install).unwrap(),
            serde_json::json!({ "reason": "Install", "detail": "d" })
        );
    }

    #[test]
    fn space_app_ids_are_the_presence_prefixed_ones() {
        assert!(is_space_app_id("presence-abc"));
        assert!(!is_space_app_id("presence"));
        assert!(!is_space_app_id("forum-presence-abc"));
    }

    #[test]
    fn a_missing_names_file_is_no_names() {
        assert_eq!(parse_space_names(None), Ok(SpaceNames::new()));
    }

    #[test]
    fn a_corrupt_names_file_is_an_error() {
        assert!(parse_space_names(Some("{not json")).is_err());
        assert!(parse_space_names(Some("[\"a list\"]")).is_err());
    }

    #[test]
    fn add_then_write_then_read_keeps_the_name() {
        let names = with_space_name(SpaceNames::new(), "presence-a", "Team room");
        let read = parse_space_names(Some(&render_space_names(&names))).unwrap();
        assert_eq!(read, names);
        assert_eq!(space_display_name(&read, "presence-a"), "Team room");
    }

    #[test]
    fn add_replaces_an_existing_name() {
        let names = with_space_name(SpaceNames::new(), "presence-a", "Old");
        let names = with_space_name(names, "presence-a", "New");
        assert_eq!(names.len(), 1);
        assert_eq!(space_display_name(&names, "presence-a"), "New");
    }

    #[test]
    fn remove_drops_only_that_space() {
        let names = with_space_name(SpaceNames::new(), "presence-a", "A");
        let names = with_space_name(names, "presence-b", "B");
        let names = without_space_name(names, "presence-a");
        assert_eq!(
            names,
            SpaceNames::from([("presence-b".to_string(), "B".to_string())])
        );
        // Removing a space with no name is not an error.
        assert_eq!(without_space_name(names.clone(), "presence-z"), names);
    }

    #[test]
    fn write_replacing_replaces_the_file_through_a_temporary_beside_it() {
        let dir = std::env::temp_dir().join(format!("presence-spaces-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(SPACE_NAMES_FILE);
        std::fs::write(&path, "old").unwrap();
        write_replacing(&path, "new").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "new");
        // The temporary is in the same directory, so the rename is atomic, and
        // it is gone after.
        assert_eq!(temporary_beside(&path).parent(), path.parent());
        assert!(!temporary_beside(&path).exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_space_with_no_stored_name_shows_its_app_id() {
        assert_eq!(space_display_name(&SpaceNames::new(), "presence-a"), "presence-a");
    }
}
