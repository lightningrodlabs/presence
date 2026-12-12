import { html } from 'lit';
import { mdiCubeOutline } from '@mdi/js';
import { registerModule } from './registry';
import type { ModuleDefinition, ModuleRenderContext, ModuleStateEnvelope } from './types';
import type { SharedWalPayload } from '../../types';

function parseWalPayload(state: ModuleStateEnvelope | null): SharedWalPayload | null {
  if (!state?.payload) return null;
  try {
    return JSON.parse(state.payload) as SharedWalPayload;
  } catch {
    return null;
  }
}

const walModule: ModuleDefinition = {
  id: 'wal',
  type: 'share',
  label: 'Shared Asset',
  icon: mdiCubeOutline,
  activationControl: 'sender',
  shareWrapperClass: 'shared-wal-container',
  shareAccentColor: '#4fd1ff',

  renderShare(
    _agentPubKeyB64: string,
    state: ModuleStateEnvelope | null,
    _context: ModuleRenderContext,
  ) {
    // The sharer, and the sharer's stop button, are in the frame's header
    // strip (room-view.ts, renderSharedPanel).
    const wal = parseWalPayload(state);
    if (!wal) return html``;

    return html`
      <shared-wal-embed
        .src=${wal.weaveUrl}
        style="flex: 1;"
      ></shared-wal-embed>
    `;
  },
};

registerModule(walModule);
