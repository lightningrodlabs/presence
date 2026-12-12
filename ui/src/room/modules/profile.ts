/**
 * The `profile` module: receive-only, no toolbar button and no user-facing
 * activation, registered the way `voice-rx` is in `voice.ts`. It exists for
 * the `onData` hook, which routes a peer's profile ask or answer to the
 * receiving store's `ProfileExchange` (`profile-exchange.ts`). A store
 * built without the exchange (no `ownProfile`/`peerProfiles` deps) drops
 * the chunk.
 */
import { mdiAccountCircle } from '@mdi/js';
import { registerModule } from './registry';
import type { ModuleDefinition } from './types';
import { PROFILE_MODULE_ID } from '../../profile-exchange';

const profileModule: ModuleDefinition = {
  id: PROFILE_MODULE_ID,
  type: 'agent',
  label: 'Profile',
  icon: mdiAccountCircle,
  activationControl: 'sender',

  onData(agentPubKeyB64, chunk, store) {
    store.profileExchange?.onData(agentPubKeyB64, chunk);
  },
};

registerModule(profileModule);
