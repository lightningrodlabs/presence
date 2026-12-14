import {
  AgentPubKeyB64,
  AppInfo,
  CellType,
  ClonedCell,
  ProvisionedCell,
} from '@holochain/client';
import {
  AudioLinkState,
  ConnectionStatus,
  LastSeenBucket,
  StreamAndTrackInfo,
  TrackInfo,
} from './types';

export type CellTypes = {
  provisioned: ProvisionedCell;
  cloned: ClonedCell[];
};

export function groupRoomNetworkSeed(appletNetworkSeed: string, uuid: string) {
  return `groupRoom#${appletNetworkSeed}#${uuid}`;
}

export function getCellTypes(appInfo: AppInfo): CellTypes {
  const provisionedCellInfo = appInfo.cell_info.presence.find(
    cellInfo => cellInfo.type === CellType.Provisioned
  );
  const provisionedCell = provisionedCellInfo
    ? provisionedCellInfo.value
    : undefined;

  if (!provisionedCell) throw new Error('Provisioned cell not found.');
  const clonedCells = appInfo.cell_info.presence
    ? appInfo.cell_info.presence
        .filter(cellInfo => cellInfo.type === CellType.Cloned)
        .map(cellInfo => cellInfo.value)
    : [];

  return {
    provisioned: provisionedCell,
    cloned: clonedCells,
  } as CellTypes;
}

export function connectionStatusToColor(
  status?: ConnectionStatus,
  offlineColor = 'transparent'
): string {
  if (!status) return offlineColor;
  switch (status.type) {
    case 'Disconnected':
      return 'transparent';
    case 'AwaitingInit':
      return 'gray';
    case 'AcceptSent':
      return 'blue';
    case 'InitSent':
      return 'blue';
    case 'SdpExchange':
      return 'yellow';
    case 'Connected':
      return '#48e708';
    case 'Blocked':
      return '#c72100';
    default:
      return offlineColor;
  }
}

/**
 * Color for the avatar ring driven by the AudioLink FSM (parallel to the
 * WebRTC negotiation FSM). Green means "can hear" via either carrier;
 * amber flags genuine failure states that the old ring hid behind a green
 * "Connected" indicator.
 */
export function audioLinkToColor(
  state: AudioLinkState,
  offlineColor = 'transparent',
): string {
  switch (state) {
    case 'webrtc':
      return '#48e708';
    case 'signals':
      return '#48a8e7'; // distinct shade so carrier is legible at a glance
    case 'negotiating':
      return 'blue';
    case 'muted':
      return 'gray';
    case 'down':
      return '#e07070';
    case 'blocked':
      return '#c72100';
    case 'absent':
    case 'unknown':
    default:
      return offlineColor;
  }
}

export function audioLinkToText(state: AudioLinkState): string {
  switch (state) {
    case 'webrtc':
      return 'audible (webrtc)';
    case 'signals':
      return 'audible (signals)';
    case 'negotiating':
      return 'negotiating...';
    case 'muted':
      return 'muted by peer';
    case 'down':
      return 'no audio path';
    case 'blocked':
      return 'blocked';
    case 'absent':
      return 'not in room';
    case 'unknown':
    default:
      return 'unknown';
  }
}

export function lastSeenBucketToColor(bucket: LastSeenBucket): string {
  switch (bucket) {
    case 'fresh':
      return '#48e708';
    case 'stale':
      return '#ffd900';
    case 'gone':
    case 'unknown':
    default:
      return 'gray';
  }
}

export function lastSeenBucketToText(bucket: LastSeenBucket): string {
  switch (bucket) {
    case 'fresh':
      return 'signal received in the last 15s';
    case 'stale':
      return 'signal received in the last 30s';
    case 'gone':
      return 'no signal in the last 30s';
    case 'unknown':
    default:
      return 'no signal received yet';
  }
}

export const sortConnectionStatuses = (
  a: [AgentPubKeyB64, ConnectionStatus],
  b: [AgentPubKeyB64, ConnectionStatus]
) => {
  const [pubkey_a, status_a] = a;
  const [pubkey_b, status_b] = b;
  // If both have equal connection status, sort by pubkey
  if (status_a.type === status_b.type) {
    return pubkey_a.localeCompare(pubkey_b);
  }
  // Disconnected is last
  if (status_a.type === 'Disconnected') return 1;
  if (status_b.type === 'Disconnected') return -1;
  // Everything else gets sorted by pubkey
  return pubkey_a.localeCompare(pubkey_b);

  // Connected is first - this is not being used for now as it may be harder to follow
  // state changes visually if the icons move around
  // if (status_a.type === "Connected") return 1;
  // if (status_b.type === "Connected") return -1;
};

export function getStreamInfo(
  stream: MediaStream | undefined | null
): StreamAndTrackInfo {
  let streamInfo: StreamAndTrackInfo = {
    stream: null,
    tracks: [],
  };

  if (stream) {
    const tracks = stream.getTracks();
    const tracksInfo: TrackInfo[] = [];
    tracks.forEach(track => {
      tracksInfo.push({
        kind: track.kind as 'audio' | 'video',
        enabled: track.enabled,
        muted: track.muted,
        readyState: track.readyState,
      });
    });
    streamInfo = {
      stream: {
        active: stream.active,
      },
      tracks: tracksInfo,
    };
  }
  return streamInfo;
}

export function readLocalStorage<T>(key: string): T | null;
// eslint-disable-next-line no-redeclare
export function readLocalStorage<T>(key: string, defaultValue?: T): T;
// eslint-disable-next-line no-redeclare
export function readLocalStorage<T>(key: string, defaultValue?: T): T | null {
  const val = window.localStorage.getItem(key);
  if (val) return JSON.parse(val);
  return defaultValue || null;
}

export function writeLocalStorage<T>(key: string, value: T): void {
  window.localStorage.setItem(key, JSON.stringify(value));
}

export function readSessionStorage<T>(key: string): T | null;
// eslint-disable-next-line no-redeclare
export function readSessionStorage<T>(key: string, defaultValue?: T): T;
// eslint-disable-next-line no-redeclare
export function readSessionStorage<T>(key: string, defaultValue?: T): T | null {
  const val = window.sessionStorage.getItem(key);
  if (val) return JSON.parse(val);
  return defaultValue || null;
}

export function writeSessionStorage<T>(key: string, value: T): void {
  window.sessionStorage.setItem(key, JSON.stringify(value));
}

export const downloadJson = (filename: string, text: string) => {
  const element = document.createElement('a');
  element.setAttribute(
    'href',
    `data:text/json;charset=utf-8,${encodeURIComponent(text)}`
  );
  element.setAttribute('download', filename);

  element.style.display = 'none';
  document.body.appendChild(element);

  element.click();

  document.body.removeChild(element);
};

/**
 * The one way the page saves a JSON file: through the host when it has a
 * save (stand-alone, which then shows where the file went), else as a
 * browser download. Resolves once the file is saved; rejects if the host
 * could not save it, so a caller can keep what it would have cleared.
 */
export async function saveJsonFile(
  host: { saveTextFile?(filename: string, text: string): Promise<string> } | undefined,
  filename: string,
  text: string,
): Promise<void> {
  if (!host?.saveTextFile) {
    downloadJson(filename, text);
    return;
  }
  try {
    const path = await host.saveTextFile(filename, text);
    showSaveNotice(`Saved ${path}`, false);
  } catch (e) {
    showSaveNotice(`Could not save ${filename}: ${e}`, true);
    throw e;
  }
}

/** How long a save notice stays: a paint timer, not a liveness window. */
const SAVE_NOTICE_MS = 8000;

/**
 * A notice at the bottom of the page that does not block it, removed on a
 * click or after `SAVE_NOTICE_MS`. Not `window.alert`: in the stand-alone
 * app's webview the dialog never showed and the page waited on it forever
 * (2026-12-14).
 */
function showSaveNotice(text: string, isError: boolean): void {
  const el = document.createElement('div');
  el.setAttribute('data-save-notice', '');
  el.setAttribute('role', isError ? 'alert' : 'status');
  el.textContent = text;
  el.style.cssText = [
    'position:fixed', 'left:50%', 'bottom:24px', 'transform:translateX(-50%)',
    'z-index:2147483647', 'max-width:80vw', 'padding:10px 16px', 'border-radius:8px',
    'font:14px sans-serif', 'color:#fff', 'cursor:pointer', 'overflow-wrap:anywhere',
    `background:${isError ? '#b3261e' : '#333'}`, 'box-shadow:0 2px 8px rgba(0,0,0,.3)',
  ].join(';');
  el.addEventListener('click', () => el.remove());
  document.body.appendChild(el);
  setTimeout(() => el.remove(), SAVE_NOTICE_MS);
}

export function formattedDate(): string {
  const date = new Date();
  return `${date.getFullYear()}-${
    date.getMonth() + 1
  }-${date.getDate()}-${date.getHours()}_${`00${date.getMinutes()}`.slice(
    -2
  )}_${`00${date.getSeconds()}`.slice(-2)}`;
}
