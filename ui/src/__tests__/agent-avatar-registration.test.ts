// @vitest-environment jsdom
/**
 * View-layer round (§8 view-misc row): <agent-avatar> collision pin.
 *
 * Two facts this file mechanizes:
 *
 * 1. The tag `agent-avatar` is registered by OUR lobby/agent-avatar.ts.
 *    The @holochain-open-dev/profiles library ships an element with the
 *    SAME tag name (dist/elements/agent-avatar.js); if any import chain
 *    ever pulls the library registration in alongside ours, the second
 *    customElements.define throws and module evaluation dies at load —
 *    in the field that is a blank app, not a test failure. The identity
 *    assertion below fails first: the constructor registered for the tag
 *    must be the local class.
 *
 * 2. Importing ONLY room-view registers the tag its subtree renders.
 *    Before this round room-view used <agent-avatar> in its template but
 *    imported no registration; the tag resolved only because presence-app
 *    transitively loaded lobby/list-online-agents → lobby/agent-avatar,
 *    and Lit renders an unknown tag inert, with no error. Two parts of
 *    room-view's subtree render it: room-view's own video-off strip
 *    (`_renderVideoOffStrip`, which sets `nameTooltip`), whose registration
 *    room-view imports itself (`import '../lobby/agent-avatar'`), and the
 *    Hearth's mention popup (hearth/elements/hearth-mention-popup.ts),
 *    which imports it too.
 *
 * Imports are dynamic and ordered: a static `import '../lobby/agent-avatar'`
 * here would register the tag itself and make fact 2 vacuously green — the
 * constructor is captured after loading room-view but before this file
 * touches the lobby module.
 */
import { describe, it, expect } from 'vitest';

describe('agent-avatar tag registration', () => {
  it('room-view alone registers the tag its subtree renders, and the constructor is the local lobby class', async () => {
    await import('../room/room-view');
    // Captured BEFORE this file imports the lobby module — if room-view's
    // subtree dropped its registration import, this is undefined, not
    // repaired by the identity lookup below.
    const registered = customElements.get('agent-avatar');
    expect(registered).toBeDefined();

    const { AgentAvatar } = await import('../lobby/agent-avatar');
    expect(registered).toBe(AgentAvatar);
  });
});
