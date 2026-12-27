//! Choosing where the app's sound plays, on Linux.
//!
//! WebKitGTK gives the page no way to do it: `AudioContext.setSinkId` does
//! not exist, and all signals voice plays through one `AudioContext`. So the
//! app moves its own playback streams in the sound server (PulseAudio, or
//! PipeWire's PulseAudio server) with `pactl`, which is what a mixer such as
//! pavucontrol does. Measured 2026-12-24 with
//! `apps/standalone/scripts/audio-output-probe.py` (mode `os-move`) on
//! WebKitGTK 2.50.4: both the `AudioContext` stream and a media element's
//! stream play on the chosen sink after the move.
//!
//! The app finds its streams by a property that `tag_streams` puts into
//! `PULSE_PROP` before the webview starts: libpulse adds it to every stream
//! of this process and of the web process it starts.
//!
//! Declared: WirePlumber 0.4 saves a moved stream's target as a rule keyed
//! by the stream's role (`Music`, `webaudio`), as it does for a move made in
//! a mixer, so another app's stream of the same role can follow the choice.
//! `state.restore-target=false` in the tag asks it not to; 0.4.17 does not
//! honor that from a client (its `restore-stream.lua` compares with a
//! boolean). Without `pactl` the commands answer "not supported" and the
//! page shows no output rows.

use serde::Serialize;

/// The stream property that marks this app instance's streams.
pub const TAG_KEY: &str = "presence.instance";

/// One place sound can play.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioOutput {
    /// The sound server's sink name; what `set_audio_output` takes.
    pub id: String,
    pub label: String,
    pub is_default: bool,
}

/// `PULSE_PROP` with our tag added to what the environment already held.
pub fn pulse_prop_with_tag(existing: Option<&str>, tag: &str) -> String {
    let ours = format!("{TAG_KEY}={tag} state.restore-target=false");
    match existing.map(str::trim).filter(|e| !e.is_empty()) {
        Some(e) => format!("{e} {ours}"),
        None => ours,
    }
}

/// The sinks of `pactl -f json list sinks`. Monitors are sources, so none is
/// in that list. Malformed input gives an empty list.
pub fn parse_outputs(sinks_json: &str, default_sink: &str) -> Vec<AudioOutput> {
    let Ok(serde_json::Value::Array(sinks)) = serde_json::from_str(sinks_json) else {
        return Vec::new();
    };
    sinks
        .iter()
        .filter_map(|s| {
            let id = s.get("name")?.as_str()?.to_string();
            let label = s
                .get("description")
                .and_then(|d| d.as_str())
                .filter(|d| !d.is_empty())
                .unwrap_or(&id)
                .to_string();
            let is_default = id == default_sink;
            Some(AudioOutput { id, label, is_default })
        })
        .collect()
}

/// The indexes of the streams in `pactl -f json list sink-inputs` that carry
/// our tag and do not play on sink `target` (an index of `list sinks`).
pub fn streams_to_move(sink_inputs_json: &str, tag: &str, target: u64) -> Vec<u64> {
    let Ok(serde_json::Value::Array(inputs)) = serde_json::from_str(sink_inputs_json) else {
        return Vec::new();
    };
    inputs
        .iter()
        .filter(|i| {
            i.get("properties").and_then(|p| p.get(TAG_KEY)).and_then(|t| t.as_str()) == Some(tag)
        })
        .filter(|i| i.get("sink").and_then(|s| s.as_u64()) != Some(target))
        .filter_map(|i| i.get("index")?.as_u64())
        .collect()
}

/// The index of sink `name` in `pactl -f json list sinks`.
pub fn sink_index(sinks_json: &str, name: &str) -> Option<u64> {
    let serde_json::Value::Array(sinks) = serde_json::from_str(sinks_json).ok()? else {
        return None;
    };
    sinks
        .iter()
        .find(|s| s.get("name").and_then(|n| n.as_str()) == Some(name))?
        .get("index")?
        .as_u64()
}

/// Whether a line of `pactl subscribe` says that a playback stream appeared.
/// A changed stream is not acted on: volume, mute and cork changes arrive as
/// `change` too, and each event handled costs three `pactl` runs.
pub fn is_stream_event(line: &str) -> bool {
    line.contains("'new' on sink-input #")
}

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};
    use std::sync::{Arc, Mutex};

    /// A system sound tool. `LD_LIBRARY_PATH` is not passed on: an AppImage
    /// and the nix dev shell both set it to their own libraries, with which
    /// the system's `pactl` does not start (seen in the dev shell,
    /// 2026-12-24).
    pub(super) fn sound_tool(name: &str) -> Command {
        let mut command = Command::new(name);
        command.env_remove("LD_LIBRARY_PATH").stdin(Stdio::null());
        command
    }

    fn pactl(args: &[&str]) -> Option<String> {
        let out = sound_tool("pactl").args(args).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    }

    fn tag() -> String {
        std::process::id().to_string()
    }

    /// Call once, before any webview exists.
    pub fn tag_streams() {
        let existing = std::env::var("PULSE_PROP").ok();
        // Called at the top of `run`, before any other thread exists.
        std::env::set_var("PULSE_PROP", pulse_prop_with_tag(existing.as_deref(), &tag()));
    }

    #[derive(Default)]
    pub struct AudioOutputState {
        /// What the user chose in this run: `None` before any choice (the
        /// app then moves nothing), `Some(None)` the system default,
        /// `Some(Some(name))` a sink.
        chosen: Arc<Mutex<Option<Option<String>>>>,
        watcher: Mutex<Option<Child>>,
    }

    impl Drop for AudioOutputState {
        fn drop(&mut self) {
            if let Some(mut child) = self.watcher.lock().unwrap().take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }

    /// Moves our streams that are not on sink `name` to it.
    pub(super) fn move_streams(name: &str) -> Result<(), String> {
        let sinks = pactl(&["-f", "json", "list", "sinks"]).ok_or("pactl failed")?;
        let target = sink_index(&sinks, name).ok_or("That output is not available")?;
        let inputs = pactl(&["-f", "json", "list", "sink-inputs"]).ok_or("pactl failed")?;
        for index in streams_to_move(&inputs, &tag(), target) {
            // A stream can end between the list and the move.
            let _ = pactl(&["move-sink-input", &index.to_string(), name]);
        }
        Ok(())
    }

    /// Moves our streams to the choice; the system default is read each time,
    /// because it can change.
    fn apply(choice: &Option<String>) -> Result<(), String> {
        match choice {
            Some(name) => move_streams(name),
            None => {
                let default = pactl(&["get-default-sink"]).ok_or("pactl failed")?;
                move_streams(default.trim())
            }
        }
    }

    /// Follows the sound server's events and moves each new stream of ours
    /// to the choice, from the first choice on. The default is kept the same
    /// way, because the session manager can route a new stream by a saved
    /// rule (see the module comment).
    /// `pactl subscribe`, bound to the life of the thread that starts it:
    /// the child must not outlive the app, also when the app is killed and
    /// `Drop` does not run. Without the signal a killed app left
    /// `pactl subscribe` running (seen 2026-12-26).
    pub(super) fn watcher_command() -> Command {
        let mut command = sound_tool("pactl");
        command.arg("subscribe").stdout(Stdio::piped()).stderr(Stdio::null());
        unsafe {
            use std::os::unix::process::CommandExt;
            command.pre_exec(|| {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        command
    }

    fn start_watcher(state: &AudioOutputState) {
        let mut watcher = state.watcher.lock().unwrap();
        if watcher.is_some() {
            return;
        }
        // The watcher thread starts the child itself. The kernel sends the
        // parent-death signal when the THREAD that started a child ends, and
        // a command thread of the runtime can end while the app runs.
        let chosen = state.chosen.clone();
        let (started, child) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut command = watcher_command();
            let Ok(mut child) = command.spawn() else { return };
            let Some(stdout) = child.stdout.take() else { return };
            if started.send(child).is_err() {
                return;
            }
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if !is_stream_event(&line) {
                    continue;
                }
                let choice = chosen.lock().unwrap().clone();
                if let Some(choice) = choice {
                    let _ = apply(&choice);
                }
            }
        });
        let Ok(child) = child.recv() else { return };
        *watcher = Some(child);
    }

    pub fn outputs() -> Option<Vec<AudioOutput>> {
        let sinks = pactl(&["-f", "json", "list", "sinks"])?;
        let default = pactl(&["get-default-sink"])?;
        Some(parse_outputs(&sinks, default.trim()))
    }

    pub fn set(state: &AudioOutputState, id: Option<String>) -> Result<(), String> {
        apply(&id)?;
        *state.chosen.lock().unwrap() = Some(id);
        start_watcher(state);
        Ok(())
    }
}

/// Against the real sound server: run by hand with
/// `cargo test audio_output -- --ignored` on a machine with `pactl` and
/// `pacat`. It plays silence, loads a null sink and removes it again.
#[cfg(all(test, target_os = "linux"))]
mod live_tests {
    use super::linux::*;
    use super::*;
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    fn pactl_out(args: &[&str]) -> String {
        let out = sound_tool("pactl").args(args).output().expect("pactl runs");
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn silence() -> std::process::Child {
        sound_tool("pacat")
            .args(["--playback", "--raw", "/dev/zero"])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("pacat runs")
    }

    /// Waits until `count` streams of ours exist and all play on `sink`.
    fn all_on(sink: &str, count: usize) -> bool {
        let tag = std::process::id().to_string();
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let sinks = pactl_out(&["-f", "json", "list", "sinks"]);
            let inputs = pactl_out(&["-f", "json", "list", "sink-inputs"]);
            let ours = inputs.matches(&format!("\"{TAG_KEY}\":\"{tag}\"")).count();
            if let Some(index) = sink_index(&sinks, sink) {
                if ours == count && streams_to_move(&inputs, &tag, index).is_empty() {
                    return true;
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        false
    }

    /// Helper for the test below, run in a second process: starts the
    /// watcher child, prints its pid and waits to be killed.
    #[test]
    #[ignore]
    fn helper_holds_a_watcher_child() {
        if std::env::var("PRESENCE_WATCHER_HELPER").is_err() {
            return;
        }
        let child = watcher_command().spawn().expect("pactl subscribe starts");
        println!("WATCHER_PID {}", child.id());
        std::thread::sleep(std::time::Duration::from_secs(60));
    }

    #[test]
    #[ignore]
    fn the_watcher_child_dies_with_a_killed_app() {
        use std::io::{BufRead, BufReader};
        let mut helper = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "--nocapture", "audio_output::live_tests::helper_holds_a_watcher_child"])
            .env("PRESENCE_WATCHER_HELPER", "1")
            .stdout(std::process::Stdio::piped())
            .spawn()
            .expect("the helper starts");
        let pid = BufReader::new(helper.stdout.take().unwrap())
            .lines()
            .map_while(Result::ok)
            .find_map(|l| l.split("WATCHER_PID ").nth(1).map(|p| p.trim().to_string()))
            .expect("the helper printed the child's pid");
        let alive = |pid: &str| {
            std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .map(|s| !s.contains(") Z "))
                .unwrap_or(false)
        };
        assert!(alive(&pid), "the watcher child runs");
        helper.kill().unwrap(); // SIGKILL: no Drop runs in the helper
        helper.wait().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        assert!(!alive(&pid), "the watcher child is gone after its app was killed");
    }

    #[test]
    #[ignore = "needs a running sound server"]
    fn our_streams_follow_the_choice_and_other_streams_do_not() {
        let sink = format!("presence_test_{}", std::process::id());
        let module = pactl_out(&["load-module", "module-null-sink", &format!("sink_name={sink}")]);
        let default = pactl_out(&["get-default-sink"]).trim().to_string();
        // Not ours: started before the tag is in the environment.
        let mut other = silence();
        tag_streams();
        let mut first = silence();
        assert!(all_on(&default, 1), "our stream starts on the default sink");

        let state = AudioOutputState::default();
        assert!(outputs().expect("pactl lists sinks").iter().any(|o| o.id == sink));
        set(&state, Some(sink.clone())).expect("the choice is applied");
        assert!(all_on(&sink, 1), "a running stream moves to the chosen sink");
        // A stream that starts after the choice (a chime, a new AudioContext).
        let mut second = silence();
        assert!(all_on(&sink, 2), "a new stream moves to the chosen sink");
        let on_test_sink = pactl_out(&["-f", "json", "list", "sink-inputs"]);
        let index = sink_index(&pactl_out(&["-f", "json", "list", "sinks"]), &sink).unwrap();
        let there = serde_json::from_str::<serde_json::Value>(&on_test_sink).unwrap();
        let count = there.as_array().unwrap().iter().filter(|i| i["sink"].as_u64() == Some(index)).count();
        assert_eq!(count, 2, "the other program's stream stays where it was");

        assert_eq!(set(&state, Some("no_such_sink".into())), Err("That output is not available".into()));
        set(&state, None).expect("back to the default");
        assert!(all_on(&default, 2), "the default choice moves the streams back");

        for child in [&mut other, &mut first, &mut second] {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = sound_tool("pactl").args(["unload-module", module.trim()]).status();
    }
}

#[cfg(target_os = "linux")]
pub use linux::{tag_streams, AudioOutputState};

#[cfg(not(target_os = "linux"))]
#[derive(Default)]
pub struct AudioOutputState;

/// The outputs the user can choose, or `null` where the app cannot move its
/// sound (not Linux, or no `pactl`).
#[tauri::command]
pub async fn audio_outputs() -> Option<Vec<AudioOutput>> {
    #[cfg(target_os = "linux")]
    {
        tauri::async_runtime::spawn_blocking(linux::outputs).await.ok().flatten()
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

/// Plays the app's sound on output `id`, or on the system default for `null`.
#[tauri::command]
pub fn set_audio_output(state: tauri::State<'_, AudioOutputState>, id: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        linux::set(&state, id)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (state, id);
        Err("Not supported on this system".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SINKS: &str = r#"[
        {"index": 7, "name": "alsa_output.analog", "description": "Built-in Audio"},
        {"index": 9, "name": "usb_headset", "description": ""}
    ]"#;

    const INPUTS: &str = r#"[
        {"index": 100, "sink": 7, "properties": {"presence.instance": "42", "media.role": "webaudio"}},
        {"index": 101, "sink": 9, "properties": {"presence.instance": "42", "media.role": "music"}},
        {"index": 102, "sink": 7, "properties": {"presence.instance": "43"}},
        {"index": 103, "sink": 7, "properties": {"application.name": "Other player"}}
    ]"#;

    #[test]
    fn the_tag_is_added_to_an_existing_pulse_prop() {
        assert_eq!(pulse_prop_with_tag(None, "42"), "presence.instance=42 state.restore-target=false");
        assert_eq!(pulse_prop_with_tag(Some("  "), "42"), "presence.instance=42 state.restore-target=false");
        assert_eq!(
            pulse_prop_with_tag(Some("media.role=phone"), "42"),
            "media.role=phone presence.instance=42 state.restore-target=false"
        );
    }

    #[test]
    fn outputs_carry_the_name_the_label_and_the_default() {
        assert_eq!(
            parse_outputs(SINKS, "usb_headset"),
            vec![
                AudioOutput { id: "alsa_output.analog".into(), label: "Built-in Audio".into(), is_default: false },
                // No description: the name is the label.
                AudioOutput { id: "usb_headset".into(), label: "usb_headset".into(), is_default: true },
            ]
        );
        assert!(parse_outputs("not json", "x").is_empty());
        assert!(parse_outputs("{}", "x").is_empty());
    }

    #[test]
    fn only_our_streams_that_play_elsewhere_are_moved() {
        // 101 is ours and already on sink 9; 102 is another instance; 103 another app.
        assert_eq!(streams_to_move(INPUTS, "42", 9), vec![100]);
        assert_eq!(streams_to_move(INPUTS, "42", 7), vec![101]);
        assert!(streams_to_move(INPUTS, "44", 9).is_empty());
        assert!(streams_to_move("not json", "42", 9).is_empty());
    }

    #[test]
    fn a_sink_is_found_by_name() {
        assert_eq!(sink_index(SINKS, "usb_headset"), Some(9));
        assert_eq!(sink_index(SINKS, "gone"), None);
        assert_eq!(sink_index("not json", "usb_headset"), None);
    }

    #[test]
    fn stream_events_are_new_playback_streams() {
        assert!(is_stream_event("Event 'new' on sink-input #19398"));
        assert!(!is_stream_event("Event 'change' on sink-input #19398"));
        assert!(!is_stream_event("Event 'remove' on sink-input #19398"));
        assert!(!is_stream_event("Event 'new' on source-output #5"));
        assert!(!is_stream_event("Event 'change' on sink #7"));
    }
}
