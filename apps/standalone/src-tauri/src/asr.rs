//! Local speech-to-text for the stand-alone app: whisper.cpp linked into this
//! binary (`whisper-rs`), the speech models it runs, and the commands the page
//! calls. The page side is `ui/src/host/standalone-asr.ts`, which presents
//! these commands as the same `localModels` surface Moss gives a Tool.
//!
//! What lives here and what does not:
//!   - Here: the model catalog, the download with its hash check, the choice
//!     of the active model, loading it, and one call that turns a buffer of
//!     16 kHz mono PCM into text segments.
//!   - In the page: sessions, the silence rule that ends an utterance, and the
//!     resample to 16 kHz (`ui/src/host/standalone-asr-session.ts`).
//!
//! Moss runs whisper.cpp as a separate `whisper-server` process. This app
//! links it, because iOS allows no second process and one code path then
//! serves desktop, Android and iOS.
//!
//! The catalog rows are a DECLARED PARALLEL COPY of Moss's
//! `src/main/asr/modelCatalogData.ts` (same files, same hashes, from the
//! HuggingFace LFS pointers of `ggerganov/whisper.cpp`), plus the quantized
//! `q5_1` files Moss does not list. What retires the copy: Moss publishing
//! its catalog in a package this crate can read.

use std::collections::HashMap;
use tokio::io::AsyncWriteExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;
use std::time::Instant;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, State};
use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};

/// One downloadable speech model.
pub struct ModelRow {
    pub id: &'static str,
    pub sha256: &'static str,
    pub size_bytes: u64,
    /// `fast`, `ok` or `slow`, as Moss's `latencyTier`.
    pub latency_tier: &'static str,
    /// Offered on phones too. The others are desktop only: their size and
    /// their decode time do not suit a phone.
    pub phone: bool,
}

pub const CATALOG: &[ModelRow] = &[
    ModelRow {
        id: "tiny.en-q5_1",
        sha256: "c77c5766f1cef09b6b7d47f21b546cbddd4157886b3b5d6d4f709e91e66c7c2b",
        size_bytes: 32_166_155,
        latency_tier: "fast",
        phone: true,
    },
    ModelRow {
        id: "tiny-q5_1",
        sha256: "818710568da3ca15689e31a743197b520007872ff9576237bda97bd1b469c3d7",
        size_bytes: 32_152_673,
        latency_tier: "fast",
        phone: true,
    },
    ModelRow {
        id: "base.en-q5_1",
        sha256: "4baf70dd0d7c4247ba2b81fafd9c01005ac77c2f9ef064e00dcf195d0e2fdd2f",
        size_bytes: 59_721_011,
        latency_tier: "ok",
        phone: true,
    },
    ModelRow {
        id: "base-q5_1",
        sha256: "422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898",
        size_bytes: 59_707_625,
        latency_tier: "ok",
        phone: true,
    },
    ModelRow {
        id: "base.en",
        sha256: "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002",
        size_bytes: 147_964_211,
        latency_tier: "ok",
        phone: false,
    },
    ModelRow {
        id: "base",
        sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe",
        size_bytes: 147_951_465,
        latency_tier: "ok",
        phone: false,
    },
    ModelRow {
        id: "small.en",
        sha256: "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d",
        size_bytes: 487_614_201,
        latency_tier: "ok",
        phone: false,
    },
    ModelRow {
        id: "small",
        sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
        size_bytes: 487_601_967,
        latency_tier: "ok",
        phone: false,
    },
];

/// Where the model files come from.
const MODEL_BASE_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";

/// The file that names the active model, beside the model files.
const ACTIVE_FILE: &str = "active";

/// Decode threads, as Moss's `DEFAULT_THREADS`.
const MAX_THREADS: usize = 4;

/// The catalog row for `id`, if this build offers it.
pub fn offered_row(id: &str, phone_build: bool) -> Option<&'static ModelRow> {
    CATALOG.iter().find(|row| row.id == id && (row.phone || !phone_build))
}

pub fn model_file_name(id: &str) -> String {
    format!("ggml-{id}.bin")
}

/// True for a model that knows one language only (`base.en`, `tiny.en-q5_1`).
pub fn english_only(id: &str) -> bool {
    id.split('-').next().is_some_and(|stem| stem.ends_with(".en"))
}

/// PCM16 little-endian bytes as the floats whisper takes. An odd last byte
/// is dropped.
pub fn pcm16le_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0)
        .collect()
}

/// What a finished download must be before it becomes a model file.
pub fn check_download(row: &ModelRow, received: u64, sha256_hex: &str) -> Result<(), String> {
    if received != row.size_bytes {
        return Err(format!(
            "download of {} has {received} bytes, expected {}",
            row.id, row.size_bytes
        ));
    }
    if !sha256_hex.eq_ignore_ascii_case(row.sha256) {
        return Err(format!("download of {} failed its hash check", row.id));
    }
    Ok(())
}

/// The active model: the id in the `active` file, if this build offers it
/// and its file is there.
pub fn active_model(dir: &Path, phone_build: bool) -> Option<&'static ModelRow> {
    let id = std::fs::read_to_string(dir.join(ACTIVE_FILE)).ok()?;
    let row = offered_row(id.trim(), phone_build)?;
    dir.join(model_file_name(row.id)).is_file().then_some(row)
}

fn set_active_file(dir: &Path, id: Option<&str>) -> Result<(), String> {
    let path = dir.join(ACTIVE_FILE);
    match id {
        Some(id) => std::fs::write(&path, id).map_err(|e| format!("could not write {}: {e}", path.display())),
        None => match std::fs::remove_file(&path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("could not remove {}: {e}", path.display()))
            }
            _ => Ok(()),
        },
    }
}

struct Loaded {
    id: &'static str,
    ctx: WhisperContext,
}

/// Bytes received so far by a download in progress, or how it failed.
#[derive(Clone)]
enum Download {
    Running(u64),
    Failed(String),
}

#[derive(Default)]
pub struct AsrState {
    /// The loaded model. Held for the length of a load or a decode, so
    /// decodes run one at a time.
    engine: Arc<Mutex<Option<Loaded>>>,
    /// True while a model file is being read into memory.
    loading: Arc<AtomicBool>,
    /// The id of the loaded model, readable without waiting for a decode.
    loaded_id: Arc<Mutex<Option<&'static str>>>,
    downloads: Arc<Mutex<HashMap<&'static str, Download>>>,
}

fn models_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no data directory: {e}"))?
        .join("speech-models");
    std::fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

#[derive(Serialize)]
pub struct ModelInfo {
    id: &'static str,
    size_bytes: u64,
    latency_tier: &'static str,
    english_only: bool,
    installed: bool,
    active: bool,
    /// Bytes received, while a download runs.
    downloading: Option<u64>,
    /// Why the last download of this model failed, until the next one starts.
    download_error: Option<String>,
}

/// The models this build offers, with what is on disk.
#[tauri::command]
pub async fn asr_models(app: AppHandle, state: State<'_, AsrState>) -> Result<Vec<ModelInfo>, String> {
    let dir = models_dir(&app)?;
    let active = active_model(&dir, cfg!(mobile)).map(|row| row.id);
    let downloads = state.downloads.lock().map_err(|e| e.to_string())?.clone();
    Ok(CATALOG
        .iter()
        .filter(|row| row.phone || cfg!(desktop))
        .map(|row| {
            let (downloading, download_error) = match downloads.get(row.id) {
                Some(Download::Running(n)) => (Some(*n), None),
                Some(Download::Failed(e)) => (None, Some(e.clone())),
                None => (None, None),
            };
            ModelInfo {
                id: row.id,
                size_bytes: row.size_bytes,
                latency_tier: row.latency_tier,
                english_only: english_only(row.id),
                installed: dir.join(model_file_name(row.id)).is_file(),
                active: active == Some(row.id),
                downloading,
                download_error,
            }
        })
        .collect())
}

async fn download(row: &'static ModelRow, dir: &Path, progress: impl Fn(u64)) -> Result<(), String> {
    let name = model_file_name(row.id);
    let part = dir.join(format!("{name}.part"));
    let url = format!("{MODEL_BASE_URL}{name}");
    let client = reqwest::Client::builder()
        .connect_timeout(DOWNLOAD_CONNECT_TIMEOUT)
        .build()
        .map_err(|e| format!("could not fetch {url}: {e}"))?;
    let mut response = client
        .get(&url)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("could not fetch {url}: {e}"))?;
    let mut file = tokio::fs::File::create(&part)
        .await
        .map_err(|e| format!("could not create {}: {e}", part.display()))?;
    let mut hasher = Sha256::new();
    let mut received = 0u64;
    loop {
        // A connection that stalls mid-body would otherwise hold the
        // download, and every retry of it, until the app quits.
        let next = tokio::time::timeout(DOWNLOAD_STALL_TIMEOUT, response.chunk())
            .await
            .map_err(|_| format!("download of {name} stalled"))?
            .map_err(|e| format!("download of {name} broke: {e}"))?;
        let Some(chunk) = next else { break };
        received += chunk.len() as u64;
        // A server that sends more than the catalog says is not sending the model.
        if received > row.size_bytes {
            return Err(format!("download of {name} is larger than {} bytes", row.size_bytes));
        }
        hasher.update(&chunk);
        file.write_all(&chunk).await.map_err(|e| format!("could not write {}: {e}", part.display()))?;
        progress(received);
    }
    file.sync_all().await.map_err(|e| format!("could not write {}: {e}", part.display()))?;
    drop(file);
    check_download(row, received, &hex::encode(hasher.finalize()))?;
    tokio::fs::rename(&part, dir.join(&name)).await.map_err(|e| format!("could not store {name}: {e}"))
}

/// Download a model, check its hash and store it. Resolves when the file is
/// stored; `asr_models` shows the progress meanwhile. The first model stored
/// becomes the active one.
#[tauri::command]
pub async fn asr_download_model(app: AppHandle, state: State<'_, AsrState>, id: String) -> Result<(), String> {
    let row = offered_row(&id, cfg!(mobile)).ok_or_else(|| format!("no such speech model: {id}"))?;
    let dir = models_dir(&app)?;
    if dir.join(model_file_name(row.id)).is_file() {
        return Ok(());
    }
    {
        let mut downloads = state.downloads.lock().map_err(|e| e.to_string())?;
        if matches!(downloads.get(row.id), Some(Download::Running(_))) {
            return Err(format!("{} is already downloading", row.id));
        }
        downloads.insert(row.id, Download::Running(0));
    }
    let downloads = state.downloads.clone();
    let result = download(row, &dir, |received| {
        if let Ok(mut d) = downloads.lock() {
            d.insert(row.id, Download::Running(received));
        }
    })
    .await;
    let mut downloads = state.downloads.lock().map_err(|e| e.to_string())?;
    match &result {
        Ok(()) => {
            downloads.remove(row.id);
            if active_model(&dir, cfg!(mobile)).is_none() {
                set_active_file(&dir, Some(row.id))?;
            }
        }
        Err(e) => {
            let _ = std::fs::remove_file(dir.join(format!("{}.part", model_file_name(row.id))));
            downloads.insert(row.id, Download::Failed(e.clone()));
        }
    }
    result
}

/// Lock the engine. A panic during a decode poisons the mutex; the slot is
/// emptied then, so the next call loads the model again instead of failing
/// for the rest of the session.
fn lock_engine(engine: &Mutex<Option<Loaded>>) -> MutexGuard<'_, Option<Loaded>> {
    engine.lock().unwrap_or_else(|poisoned: PoisonError<_>| {
        let mut slot = poisoned.into_inner();
        *slot = None;
        slot
    })
}

/// Drop the loaded model. The engine lock is held for a whole decode or
/// model load, so it is taken on a blocking thread, never on the runtime.
async fn unload(state: &AsrState) -> Result<(), String> {
    let (engine, loaded_id) = (state.engine.clone(), state.loaded_id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        *lock_engine(&engine) = None;
        *loaded_id.lock().map_err(|e| e.to_string())? = None;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Delete a model file. Deleting the active model leaves none active.
#[tauri::command]
pub async fn asr_remove_model(app: AppHandle, state: State<'_, AsrState>, id: String) -> Result<(), String> {
    let row = offered_row(&id, cfg!(mobile)).ok_or_else(|| format!("no such speech model: {id}"))?;
    let dir = models_dir(&app)?;
    if active_model(&dir, cfg!(mobile)).map(|r| r.id) == Some(row.id) {
        set_active_file(&dir, None)?;
        unload(&state).await?;
    }
    match std::fs::remove_file(dir.join(model_file_name(row.id))) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("could not remove {}: {e}", row.id)),
        _ => Ok(()),
    }
}

/// Choose the model that transcribes; `null` turns transcription off. The
/// loaded model, if it is another one, is dropped.
#[tauri::command]
pub async fn asr_set_active_model(
    app: AppHandle,
    state: State<'_, AsrState>,
    id: Option<String>,
) -> Result<(), String> {
    let dir = models_dir(&app)?;
    match id {
        None => set_active_file(&dir, None)?,
        Some(id) => {
            let row = offered_row(&id, cfg!(mobile)).ok_or_else(|| format!("no such speech model: {id}"))?;
            if !dir.join(model_file_name(row.id)).is_file() {
                return Err(format!("{} is not downloaded", row.id));
            }
            set_active_file(&dir, Some(row.id))?;
        }
    }
    let active = active_model(&dir, cfg!(mobile)).map(|row| row.id);
    let loaded = *state.loaded_id.lock().map_err(|e| e.to_string())?;
    // With no active model, unload whatever is there: a load in flight has
    // not written `loaded_id` yet.
    if active.is_none() || loaded != active {
        unload(&state).await?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct AsrStatus {
    /// The active model, or null when there is none.
    model: Option<&'static str>,
    latency_tier: Option<&'static str>,
    /// ISO 639-1 codes the active model transcribes.
    languages: Vec<&'static str>,
    /// `idle`, `starting` or `ready`, as Moss's `AsrHostStatus`.
    state: &'static str,
}

/// Every language code whisper knows, from the library itself.
fn all_languages() -> Vec<&'static str> {
    (0..=whisper_rs::get_lang_max_id()).filter_map(whisper_rs::get_lang_str).collect()
}

#[tauri::command]
pub async fn asr_status(app: AppHandle, state: State<'_, AsrState>) -> Result<AsrStatus, String> {
    let dir = models_dir(&app)?;
    let active = active_model(&dir, cfg!(mobile));
    let loaded = *state.loaded_id.lock().map_err(|e| e.to_string())?;
    let engine_state = if state.loading.load(Ordering::SeqCst) {
        "starting"
    } else if loaded.is_some() && loaded == active.map(|row| row.id) {
        "ready"
    } else {
        "idle"
    };
    Ok(AsrStatus {
        model: active.map(|row| row.id),
        latency_tier: active.map(|row| row.latency_tier),
        languages: match active {
            None => vec![],
            Some(row) if english_only(row.id) => vec!["en"],
            Some(_) => all_languages(),
        },
        state: engine_state,
    })
}

/// True where whisper must not use the GPU. ggml puts model weights in Metal
/// memory whenever the build has Metal, and aborts the app
/// (`ggml_backend_sched_backend_id_from_cur`, ggml-backend.cpp:807) if no
/// running backend can use that memory for an operation. Two ways lead there:
/// `ggml_metal_init` fails (whisper then only logs an error, but the weights
/// are already in Metal memory), or the GPU has neither Apple7 nor Metal3
/// support, so Metal refuses `MUL_MAT` (ggml-metal-device.m). TestFlight build
/// 121 aborted there on an iPhone 12 (A14, an Apple7 GPU, so probably the
/// first way; the abort text is not in the crash log). Intel Macs can have a
/// GPU of the second kind. On the CPU every tensor is in CPU memory.
fn gpu_unsafe_target() -> bool {
    cfg!(any(
        target_os = "ios",
        all(target_os = "macos", target_arch = "x86_64")
    ))
}

/// The parameters of every whisper context this app loads: `base` (the
/// library default) with the GPU off where it is unsafe.
fn context_params(
    mut base: WhisperContextParameters<'static>,
    gpu_unsafe: bool,
) -> WhisperContextParameters<'static> {
    let gpu = base.use_gpu && !gpu_unsafe;
    base.use_gpu(gpu);
    base
}

/// Make `slot` hold the active model. Runs on a blocking thread: reading a
/// model file takes from a fraction of a second to several seconds.
fn ensure_loaded<'a>(
    slot: &'a mut Option<Loaded>,
    dir: &Path,
    loading: &AtomicBool,
    loaded_id: &Mutex<Option<&'static str>>,
) -> Result<&'a Loaded, String> {
    let row = active_model(dir, cfg!(mobile)).ok_or("no speech model is chosen")?;
    if slot.as_ref().map(|l| l.id) != Some(row.id) {
        *slot = None;
        loading.store(true, Ordering::SeqCst);
        let path = dir.join(model_file_name(row.id));
        // whisper.cpp prints a line per token to stderr in a debug build.
        // The hook takes those lines; with no log feature on it drops them.
        whisper_rs::install_logging_hooks();
        let result = WhisperContext::new_with_params(
            &path,
            context_params(WhisperContextParameters::default(), gpu_unsafe_target()),
        );
        loading.store(false, Ordering::SeqCst);
        let ctx = result.map_err(|e| format!("could not load {}: {e}", row.id))?;
        // The user can choose another model, or none, during the load.
        if active_model(dir, cfg!(mobile)).map(|r| r.id) != Some(row.id) {
            return Err("speech model changed".into());
        }
        *slot = Some(Loaded { id: row.id, ctx });
    }
    *loaded_id.lock().map_err(|e| e.to_string())? = Some(row.id);
    Ok(slot.as_ref().expect("set above"))
}

/// Load the active model now, so that the first decode does not wait for it.
#[tauri::command]
pub async fn asr_warm_up(app: AppHandle, state: State<'_, AsrState>) -> Result<(), String> {
    let dir = models_dir(&app)?;
    let (engine, loading, loaded_id) = (state.engine.clone(), state.loading.clone(), state.loaded_id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let mut slot = lock_engine(&engine);
        ensure_loaded(&mut slot, &dir, &loading, &loaded_id).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Drop the loaded model. The page calls it once no session has been open
/// for a while.
#[tauri::command]
pub async fn asr_unload(state: State<'_, AsrState>) -> Result<(), String> {
    let (engine, loaded_id) = (state.engine.clone(), state.loaded_id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        *lock_engine(&engine) = None;
        *loaded_id.lock().map_err(|e| e.to_string())? = None;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub struct Segment {
    text: String,
    /// Milliseconds from the start of the audio given.
    t_start: i64,
    t_end: i64,
}

#[derive(Serialize)]
pub struct Transcript {
    segments: Vec<Segment>,
    /// The language whisper detected, when none was given.
    lang: Option<&'static str>,
    infer_ms: u64,
    model: &'static str,
}

fn transcribe(loaded: &Loaded, audio: &[f32], language: Option<&str>) -> Result<Transcript, String> {
    let started = Instant::now();
    let mut whisper = loaded.ctx.create_state().map_err(|e| format!("could not start a decode: {e}"))?;
    // whisper-server's defaults, which Moss runs on: greedy with two
    // candidates, and no text carried over from the batch before.
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 2 });
    let threads = std::thread::available_parallelism().map_or(1, usize::from).min(MAX_THREADS);
    params.set_n_threads(threads as i32);
    params.set_language(Some(language.unwrap_or("auto")));
    params.set_no_context(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    whisper.full(params, audio).map_err(|e| format!("decode failed: {e}"))?;
    let segments = whisper
        .as_iter()
        .filter_map(|segment| {
            let text = segment.to_str_lossy().ok()?.trim().to_string();
            // Whisper's timestamps count hundredths of a second.
            (!text.is_empty()).then(|| Segment {
                text,
                t_start: segment.start_timestamp() * 10,
                t_end: segment.end_timestamp() * 10,
            })
        })
        .collect();
    let lang = match language {
        Some(_) => None,
        None => whisper_rs::get_lang_str(whisper.full_lang_id_from_state()),
    };
    Ok(Transcript { segments, lang, infer_ms: started.elapsed().as_millis() as u64, model: loaded.id })
}

/// The PCM of an `asr_transcribe` body. Tauri delivers a `Uint8Array` as
/// raw bytes over its custom protocol, and as a JSON array of numbers over
/// `postMessage`, which it always uses on Android and falls back to on
/// desktop (`scripts/ipc-protocol.js` in the tauri crate).
fn pcm_of_body(body: &tauri::ipc::InvokeBody) -> Result<Vec<f32>, String> {
    match body {
        tauri::ipc::InvokeBody::Raw(bytes) => Ok(pcm16le_to_f32(bytes)),
        tauri::ipc::InvokeBody::Json(serde_json::Value::Array(items)) => {
            let bytes = items
                .iter()
                .map(|v| v.as_u64().filter(|&n| n <= 255).map(|n| n as u8))
                .collect::<Option<Vec<u8>>>()
                .ok_or("asr_transcribe takes PCM bytes")?;
            Ok(pcm16le_to_f32(&bytes))
        }
        _ => Err("asr_transcribe takes PCM bytes".into()),
    }
}

/// How long a model download waits to connect, and then for each chunk.
/// Download pacing, NOT liveness.
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(30);

/// The header that carries the language of an `asr_transcribe` call.
const LANGUAGE_HEADER: &str = "x-asr-language";

/// Transcribe one utterance. The body is raw PCM16 little-endian, mono,
/// 16 kHz; the optional `x-asr-language` header is an ISO 639-1 code, and
/// without it whisper detects the language.
#[tauri::command]
pub async fn asr_transcribe(
    app: AppHandle,
    state: State<'_, AsrState>,
    request: tauri::ipc::Request<'_>,
) -> Result<Transcript, String> {
    let audio = pcm_of_body(request.body())?;
    let language = request
        .headers()
        .get(LANGUAGE_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let dir = models_dir(&app)?;
    let (engine, loading, loaded_id) = (state.engine.clone(), state.loading.clone(), state.loaded_id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        let mut slot = lock_engine(&engine);
        let loaded = ensure_loaded(&mut slot, &dir, &loading, &loaded_id)?;
        if audio.is_empty() {
            return Ok(Transcript { segments: vec![], lang: None, infer_ms: 0, model: loaded.id });
        }
        transcribe(loaded, &audio, language.as_deref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whisper_never_uses_the_gpu_where_it_is_unsafe() {
        let with_gpu = || {
            let mut p = WhisperContextParameters::default();
            p.use_gpu(true);
            p
        };
        assert!(!context_params(with_gpu(), true).use_gpu);
        assert!(context_params(with_gpu(), false).use_gpu);
        // This crate's tests run on Linux or Apple silicon.
        assert!(!gpu_unsafe_target());
    }

    #[test]
    fn a_body_from_post_message_decodes_as_the_raw_one_does() {
        // Two samples, 0x4000 (0.5) and 0x8000 (-1.0), little-endian.
        let raw = tauri::ipc::InvokeBody::Raw(vec![0x00, 0x40, 0x00, 0x80]);
        let json = tauri::ipc::InvokeBody::Json(serde_json::json!([0, 64, 0, 128]));
        assert_eq!(pcm_of_body(&raw).unwrap(), vec![0.5, -1.0]);
        assert_eq!(pcm_of_body(&json).unwrap(), vec![0.5, -1.0]);
        assert!(pcm_of_body(&tauri::ipc::InvokeBody::Json(serde_json::json!([0, 256]))).is_err());
        assert!(pcm_of_body(&tauri::ipc::InvokeBody::Json(serde_json::json!({"a": 1}))).is_err());
    }

    #[test]
    fn a_phone_build_offers_only_the_phone_rows() {
        assert!(offered_row("base.en-q5_1", true).is_some());
        assert!(offered_row("small.en", true).is_none());
        assert!(offered_row("small.en", false).is_some());
        assert!(offered_row("no-such-model", false).is_none());
        // A path is not an id.
        assert!(offered_row("../base.en", false).is_none());
    }

    #[test]
    fn every_row_has_a_sha256_and_a_unique_id() {
        let mut ids: Vec<_> = CATALOG.iter().map(|row| row.id).collect();
        ids.sort_unstable();
        ids.dedup();
        assert_eq!(ids.len(), CATALOG.len());
        for row in CATALOG {
            assert_eq!(row.sha256.len(), 64, "{}", row.id);
            assert!(row.sha256.chars().all(|c| c.is_ascii_hexdigit()), "{}", row.id);
            assert!(["fast", "ok", "slow"].contains(&row.latency_tier), "{}", row.id);
        }
        assert!(CATALOG.iter().any(|row| row.phone), "a phone build needs a model");
    }

    #[test]
    fn english_only_reads_the_stem_before_the_quantization() {
        assert!(english_only("base.en"));
        assert!(english_only("tiny.en-q5_1"));
        assert!(!english_only("base"));
        assert!(!english_only("base-q5_1"));
    }

    #[test]
    fn pcm_bytes_become_floats_in_range() {
        let bytes = [0x00, 0x00, 0xff, 0x7f, 0x00, 0x80, 0x01];
        let audio = pcm16le_to_f32(&bytes);
        assert_eq!(audio.len(), 3, "the odd last byte is dropped");
        assert_eq!(audio[0], 0.0);
        assert!((audio[1] - 32767.0 / 32768.0).abs() < 1e-6);
        assert_eq!(audio[2], -1.0);
    }

    #[test]
    fn a_download_is_stored_only_with_the_right_size_and_hash() {
        let row = &CATALOG[0];
        assert!(check_download(row, row.size_bytes, row.sha256).is_ok());
        assert!(check_download(row, row.size_bytes, &row.sha256.to_uppercase()).is_ok());
        assert!(check_download(row, row.size_bytes - 1, row.sha256).is_err());
        assert!(check_download(row, row.size_bytes, &"0".repeat(64)).is_err());
    }

    #[test]
    fn the_active_model_needs_its_file_and_an_offered_id() {
        let dir = std::env::temp_dir().join(format!("presence-asr-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(active_model(&dir, false).is_none(), "no active file");

        set_active_file(&dir, Some("small.en")).unwrap();
        assert!(active_model(&dir, false).is_none(), "named, but not downloaded");

        std::fs::write(dir.join(model_file_name("small.en")), b"x").unwrap();
        assert_eq!(active_model(&dir, false).map(|r| r.id), Some("small.en"));
        assert!(active_model(&dir, true).is_none(), "a phone build does not offer it");

        set_active_file(&dir, None).unwrap();
        assert!(active_model(&dir, false).is_none());
        set_active_file(&dir, None).unwrap();
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// The speed measurement, and the one test that runs whisper. Not part of
    /// `cargo test`: it needs a model file and a recording.
    ///
    ///   ASR_TEST_MODEL=<dir>/ggml-base.en-q5_1.bin ASR_TEST_WAV=jfk.wav \
    ///     cargo test --release decodes_a_recording -- --ignored --nocapture
    ///
    /// The recording is 16 kHz mono PCM16 with a 44-byte header (whisper.cpp's
    /// `samples/jfk.wav`). The model's id is read from its file name.
    #[test]
    #[ignore = "needs ASR_TEST_MODEL and ASR_TEST_WAV"]
    fn decodes_a_recording() {
        let model = PathBuf::from(std::env::var("ASR_TEST_MODEL").expect("ASR_TEST_MODEL"));
        let wav = std::fs::read(std::env::var("ASR_TEST_WAV").expect("ASR_TEST_WAV")).unwrap();
        let name = model.file_name().unwrap().to_string_lossy().into_owned();
        let id = name.strip_prefix("ggml-").and_then(|n| n.strip_suffix(".bin")).expect("ggml-<id>.bin");
        let row = offered_row(id, false).expect("a catalog model");
        let dir = model.parent().unwrap();
        set_active_file(dir, Some(row.id)).unwrap();

        let mut slot = None;
        let loading = AtomicBool::new(false);
        let loaded_id = Mutex::new(None);
        let load_started = Instant::now();
        let loaded = ensure_loaded(&mut slot, dir, &loading, &loaded_id).unwrap();
        let load_ms = load_started.elapsed().as_millis();
        assert_eq!(*loaded_id.lock().unwrap(), Some(row.id));

        let audio = pcm16le_to_f32(&wav[44..]);
        let audio_ms = audio.len() as u64 * 1000 / 16_000;
        let first = transcribe(loaded, &audio, Some("en")).unwrap();
        let second = transcribe(loaded, &audio, Some("en")).unwrap();
        let text: String = second.segments.iter().map(|s| s.text.as_str()).collect::<Vec<_>>().join(" ");
        println!(
            "model={} load={load_ms}ms audio={audio_ms}ms decode={}ms then {}ms ({:.1}x realtime) text={text:?}",
            row.id,
            first.infer_ms,
            second.infer_ms,
            audio_ms as f64 / second.infer_ms.max(1) as f64,
        );
        assert!(text.to_lowercase().contains("ask not what your country can do for you"), "{text}");
        assert!(second.segments.iter().all(|s| s.t_start <= s.t_end && s.t_end <= audio_ms as i64 + 1000));
        assert!(second.lang.is_none(), "a given language is not reported as detected");
    }
}
