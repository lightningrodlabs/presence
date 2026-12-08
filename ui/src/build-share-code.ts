/**
 * Gathers the share code of the space this window shows (the inverse of
 * `decodeShareCode`). Pure: the host answers and the app info are inputs.
 * The seed and DNA hash are those of the PROVISIONED cell of role
 * `presence` (not a clone), the cell `spaces.rs` reads on the Rust side.
 */
import { CellType, encodeHashToBase64, type AppInfo } from '@holochain/client';
import {
  encodeShareCode,
  SHARE_CODE_MAX_CHARS,
  SHARE_CODE_NAME_MAX_CHARS,
  type ShareCodeV1,
} from './share-code';

export type BuildShareCodeInput = {
  appInfo: AppInfo | null | undefined;
  spaceName: string | undefined;
  bootstrapUrl: string | undefined;
  relayUrl: string | undefined;
};

export type BuildShareCodeResult =
  | { ok: true; code: ShareCodeV1; text: string }
  | { ok: false; reason: 'no-bootstrap-url' | 'no-provisioned-cell' | 'code-too-long' };

/** The decoder counts UTF-16 units, so cut by units and drop a split pair. */
function cutName(name: string): string {
  let cut = name.slice(0, SHARE_CODE_NAME_MAX_CHARS);
  if (/[\uD800-\uDBFF]$/.test(cut) && cut.length < name.length) cut = cut.slice(0, -1);
  return cut;
}

export function buildShareCode(input: BuildShareCodeInput): BuildShareCodeResult {
  if (!input.bootstrapUrl) return { ok: false, reason: 'no-bootstrap-url' };
  const cell = input.appInfo?.cell_info?.presence?.find(
    c => c.type === CellType.Provisioned,
  );
  if (!cell || cell.type !== CellType.Provisioned) {
    return { ok: false, reason: 'no-provisioned-cell' };
  }
  const { cell_id, dna_modifiers } = cell.value;
  const code: ShareCodeV1 = {
    v: 1,
    seed: dna_modifiers.network_seed,
    dnaHash: encodeHashToBase64(cell_id[0]),
    name: cutName(input.spaceName ?? 'Presence'),
    bootstrapUrl: input.bootstrapUrl,
    ...(input.relayUrl ? { relayUrl: input.relayUrl } : {}),
  };
  const text = encodeShareCode(code);
  // `decodeShareCode` refuses longer text: never show a code it rejects.
  if (text.length > SHARE_CODE_MAX_CHARS) return { ok: false, reason: 'code-too-long' };
  return { ok: true, code, text };
}
