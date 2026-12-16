/**
 * Local speech-to-text in the stand-alone app, as the page sees it: the
 * `localModels` surface Moss gives a Tool (`PresenceHost.localModels`), and
 * the speech model list the user manages (`PresenceHost.speechModels`), both
 * over the Rust commands of `apps/standalone/src-tauri/src/asr.rs`.
 *
 * The engine is whisper.cpp linked into the app. Sessions are
 * `StandaloneAsrSession`s in the page; each committed utterance crosses the
 * Tauri IPC once, as raw 16 kHz mono PCM16 (`asr_transcribe`).
 *
 * The model stays loaded while a session is open. `ASR_IDLE_UNLOAD_MS` after
 * the last one closes, the page asks the Rust side to drop it (Moss's
 * `DEFAULT_IDLE_TIMEOUT_MS`; memory use, NOT a liveness predicate).
 */
import type { AsrSession, AsrSessionOptions, LocalModelCapabilities, LocalModelsApi } from '@theweave/api';
import type { Clock } from '../clock';
import type { SpeechModel, SpeechModelsApi } from './host';
import { StandaloneAsrSession, type AsrEngine } from './standalone-asr-session';

export const ASR_IDLE_UNLOAD_MS = 2 * 60 * 1000;

/** The header that carries the language of an `asr_transcribe` call. */
const LANGUAGE_HEADER = 'x-asr-language';

/** The message a session ends with when the user changes the speech model
 *  under it, as in Moss. */
export const SPEECH_MODEL_CHANGED = 'speech model changed';

/** The Tauri `invoke`, with the raw-body form `asr_transcribe` uses. */
export type AsrBridge = {
  invoke(cmd: string, args?: unknown, options?: { headers: Record<string, string> }): Promise<unknown>;
};

type AsrHostStatus = Awaited<ReturnType<LocalModelsApi['asr']['status']>>;

type RawStatus = { model: string | null; latency_tier: string | null; languages: string[]; state: string };
type RawTranscript = { segments: Array<{ text: string; t_start: number; t_end: number }>; lang: string | null };
type RawModel = {
  id: string;
  size_bytes: number;
  latency_tier: string;
  english_only: boolean;
  installed: boolean;
  active: boolean;
  downloading: number | null;
  download_error: string | null;
};

const tierOf = (raw: string | null): 'fast' | 'ok' | 'slow' =>
  raw === 'fast' || raw === 'slow' ? raw : 'ok';

/** `asr_status` as Moss's capabilities: available iff a model is chosen. */
export function capabilitiesOf(status: RawStatus): LocalModelCapabilities {
  return {
    asr: {
      available: status.model !== null,
      languages: status.model === null ? [] : status.languages,
      streaming: false,
      model: status.model ?? '',
      latencyTier: tierOf(status.latency_tier),
    },
  };
}

export function standaloneAsr(args: { bridge: AsrBridge; clock: Clock }): {
  localModels: LocalModelsApi;
  speechModels: SpeechModelsApi;
  dispose: () => void;
} {
  const { bridge, clock } = args;
  const open = new Set<StandaloneAsrSession>();
  let idleTimer: number | undefined;
  let nextSessionId = 1;

  const status = async () => (await bridge.invoke('asr_status')) as RawStatus;

  const engine: AsrEngine = {
    async transcribe(pcm, opts) {
      const body = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      const raw = (await bridge.invoke(
        'asr_transcribe',
        body,
        opts.language ? { headers: { [LANGUAGE_HEADER]: opts.language } } : undefined
      )) as RawTranscript;
      return {
        segments: raw.segments.map(s => ({ text: s.text, tStart: s.t_start, tEnd: s.t_end })),
        lang: raw.lang ?? undefined,
      };
    },
  };

  /** With no session open, unload the model after `ASR_IDLE_UNLOAD_MS`. */
  const armIdleUnload = () => {
    if (open.size > 0) return;
    clock.clearTimeout(idleTimer);
    idleTimer = clock.setTimeout(() => {
      idleTimer = undefined;
      if (open.size === 0) bridge.invoke('asr_unload').catch(() => undefined);
    }, ASR_IDLE_UNLOAD_MS);
  };

  const disarmIdleUnload = () => {
    clock.clearTimeout(idleTimer);
    idleTimer = undefined;
  };

  const onSessionClosed = (session: StandaloneAsrSession) => {
    open.delete(session);
    armIdleUnload();
  };

  const localModels: LocalModelsApi = {
    capabilities: async () => capabilitiesOf(await status()),
    asr: {
      async openSession(opts?: AsrSessionOptions): Promise<AsrSession> {
        // Before the first await: an unload that fires during the open
        // would drop the model this open is loading.
        disarmIdleUnload();
        try {
          if ((await status()).model === null) throw new Error('no speech model is chosen');
          // Load now, so that a model that cannot load fails the open, as
          // Moss's openSession does, and not the first utterance.
          await bridge.invoke('asr_warm_up');
        } catch (e) {
          armIdleUnload();
          throw e;
        }
        const session: StandaloneAsrSession = new StandaloneAsrSession(
          `standalone-asr-${nextSessionId++}`,
          engine,
          () => onSessionClosed(session),
          opts
        );
        open.add(session);
        return session;
      },
      async warmUp(): Promise<void> {
        disarmIdleUnload();
        try {
          await bridge.invoke('asr_warm_up');
        } finally {
          // A warm-up that no session follows (a declined request) must
          // not keep the model loaded for the life of the app.
          armIdleUnload();
        }
      },
      async status(): Promise<AsrHostStatus> {
        const s = (await status()).state;
        return s === 'starting' || s === 'ready' ? s : 'idle';
      },
    },
  };

  /** Sessions run on the model they opened with: end them when another
   *  model, or none, takes its place. */
  const endSessionsIfModelChanged = async (before: string | null) => {
    if ((await status()).model === before) return;
    for (const session of [...open]) session.abort(new Error(SPEECH_MODEL_CHANGED));
  };

  const speechModels: SpeechModelsApi = {
    async list(): Promise<SpeechModel[]> {
      const raw = ((await bridge.invoke('asr_models')) as RawModel[] | null) ?? [];
      return raw.map(m => ({
        id: m.id,
        sizeBytes: m.size_bytes,
        latencyTier: tierOf(m.latency_tier),
        englishOnly: m.english_only,
        installed: m.installed,
        active: m.active,
        downloading: m.downloading ?? undefined,
        downloadError: m.download_error ?? undefined,
      }));
    },
    async download(id) {
      await bridge.invoke('asr_download_model', { id });
    },
    async remove(id) {
      const before = (await status()).model;
      await bridge.invoke('asr_remove_model', { id });
      await endSessionsIfModelChanged(before);
    },
    async setActive(id) {
      const before = (await status()).model;
      await bridge.invoke('asr_set_active_model', { id });
      await endSessionsIfModelChanged(before);
    },
  };

  /** Stop the idle timer, so that a host replaced by a space switch does
   *  not unload the model under the next host's session. */
  const dispose = () => disarmIdleUnload();

  return { localModels, speechModels, dispose };
}
