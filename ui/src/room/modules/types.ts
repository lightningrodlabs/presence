import { TemplateResult } from 'lit';
import type { StreamsStore } from '../../streams-store';
import type { ModuleStateEnvelope } from '../../types';
import type { AnnotationSurfaceKind } from '../annotation-geometry';

export type { ModuleStateEnvelope };

export type ModuleType = 'agent' | 'share';
export type ModuleActivationControl = 'sender' | 'receiver';

/**
 * A multi-state icon rendered in the standardized icon strip on a pane.
 * The current state is an index into the states array, or undefined to hide.
 */
export interface ModuleIconDefinition {
  states: Array<{
    icon: string;       // SVG path (e.g. mdi icon)
    tooltip?: string;
    color?: string;
  }>;
  /** Index into states array. undefined = icon is hidden. */
  currentState: number | undefined;
  /** Called when the icon is clicked, receiving the current state index. */
  onSelect?: (currentStateIndex: number) => void;
  /** When present, clicking shows a dropdown menu instead of calling onSelect. */
  menuItems?: Array<{ label: string; action: () => void }>;
}

/**
 * Context passed to module render methods.
 */
export interface ModuleRenderContext {
  isMe: boolean;
  connected: boolean;
  circleView: boolean;
  streamsStore: StreamsStore;
  /** The local agent's public key (base64) */
  myPubKeyB64: string;
  /** Module-specific extra data passed by the pane renderer (e.g., OpenConnectionInfo for video) */
  extra?: Record<string, unknown>;
}

/**
 * Context passed to module lifecycle hooks.
 */
export interface ModuleLifecycleContext {
  streamsStore: StreamsStore;
  myPubKeyB64: string;
}

/**
 * A module definition. Modules are bundles of optional aspects:
 * - Display: renderOverlay and/or renderReplace
 * - State icons: getStateIcons for standardized icon strip
 * - State data: defaultState, produceState for reconcilable snapshots
 * - Stream: onData for ephemeral data chunks
 */
export interface ModuleDefinition {
  id: string;
  type: ModuleType;
  label: string;
  icon: string;                            // SVG path
  activationControl: ModuleActivationControl;

  // --- Display aspects ---

  /**
   * Custom element tag for overlay rendering. When set, the pane renderer
   * creates this element and passes data via properties instead of calling
   * renderOverlay(). Use when the module needs local state or independent
   * re-render boundaries.
   */
  overlayElement?: string;

  /**
   * Custom element tag for replace rendering. Same rationale as overlayElement.
   */
  replaceElement?: string;

  /**
   * Custom element tag for share rendering. Used by share-type modules
   * that need local state (e.g. timer's tick loop). The element receives
   * .agentPubKeyB64, .moduleState, .context as properties.
   */
  shareElement?: string;

  /**
   * CSS class for the share's outer wrapper. Determines the structural
   * layout (e.g. 'video-container screen-share' for aspect-ratio video tiles
   * vs 'shared-wal-container' for flex-grow flat tiles). The renderer
   * always also adds 'shared-panel-frame' and the layout sizing class.
   * Defaults to 'video-container screen-share' if omitted.
   */
  shareWrapperClass?: string;

  /**
   * Color of this share kind: the share frame's border and the kind icon
   * in the frame's header (room-view.ts, renderSharedPanel). Each kind
   * has its own so a screen and an asset are told apart at a glance.
   * Defaults to SHARE_ACCENT_DEFAULT (registry.ts).
   */
  shareAccentColor?: string;

  /**
   * Extra controls for this share's header strip, rendered in the one
   * slot after the maximize and hide buttons (the slot the sharer's own
   * frame uses for its stop button, so return nothing when context.isMe).
   */
  renderShareHeaderActions?(
    agentPubKeyB64: string,
    state: ModuleStateEnvelope | null,
    context: ModuleRenderContext,
  ): unknown;

  /**
   * Custom element tag mounted into EVERY share tile, on top of the share
   * content and under the maximize icon (room-view.ts, renderSharedPanel).
   * It receives `.sharerPubKeyB64`, `.shareModuleId` and `.context` as
   * properties. Share annotations (room/modules/annotations.ts) is the
   * first consumer.
   */
  shareOverlayElement?: string;

  /**
   * Where annotation strokes land on THIS module's share tile
   * (annotation-geometry.ts, surfaceBox). 'tile' (the default) is the
   * tile's content box; 'contained-video' is the rectangle the tile's
   * one <video> occupies under `object-fit: contain`.
   */
  annotationSurface?: AnnotationSurfaceKind;

  /** Content rendered on top of the pane, always visible when module is active. */
  renderOverlay?(
    agentPubKeyB64: string,
    state: ModuleStateEnvelope | null,
    context: ModuleRenderContext,
  ): TemplateResult;

  /** Content that fills the pane when viewer switches to this module's view. */
  renderReplace?(
    agentPubKeyB64: string,
    state: ModuleStateEnvelope | null,
    context: ModuleRenderContext,
  ): TemplateResult;

  /**
   * Content rendered as a tile in the shared panel for share-type modules.
   * Called once per (active share-module, agent) pair. The agentPubKeyB64
   * identifies whose share this is. Use context.isMe to render owner-specific
   * controls (e.g. close button).
   */
  renderShare?(
    agentPubKeyB64: string,
    state: ModuleStateEnvelope | null,
    context: ModuleRenderContext,
  ): TemplateResult;

  // --- State icon aspect ---

  /** Return icons for the standardized icon strip on the pane. */
  getStateIcons?(
    agentPubKeyB64: string,
    state: ModuleStateEnvelope | null,
    context: ModuleRenderContext,
  ): ModuleIconDefinition[];

  // --- State data aspect ---

  /** Initial JSON payload when module is activated. */
  defaultState?(): string;

  // --- Stream aspect ---

  /** Called when an ephemeral data chunk arrives from a peer. `store` is
   *  the store that received it, for a module whose receiver is owned by
   *  the store rather than by the module (`profile.ts`). */
  onData?(agentPubKeyB64: string, chunk: string, store: StreamsStore): void;

  // --- Lifecycle ---

  onActivate?(context: ModuleLifecycleContext): void;
  onDeactivate?(): void;

  /**
   * Called when a peer's active-state for THIS module transitions
   * (inactive→active or active→inactive). Not called for payload-only updates
   * while the module remains active. Fired from handleModuleState, pong
   * reconciliation, and peer-leave. Useful for arrival/leave audio cues, etc.
   */
  onPeerStateChange?(
    agentPubKeyB64: string,
    prev: ModuleStateEnvelope | null,
    next: ModuleStateEnvelope | null,
    streamsStore: StreamsStore,
  ): void;

  /**
   * Called when a peer's payload for THIS module changes while the module
   * remains active on both sides of the transition. Complements
   * `onPeerStateChange`, which only fires on active-flag flips.
   *
   * Use case: the conversation module needs to tear down a WebRTC
   * connection when a peer adds us to their `disableWebrtcWith` list,
   * which is a payload-only change (the module stays active).
   *
   * Not fired when either prev or next has `phase === 'acquiring'`.
   *
   * Implementations should be cheap and idempotent — the hook fires on
   * *any* payload diff, including high-frequency ones like mute toggles.
   * Guard on the specific field you care about inside the handler.
   */
  onModulePayloadChange?(
    agentPubKeyB64: string,
    prev: ModuleStateEnvelope,
    next: ModuleStateEnvelope,
    streamsStore: StreamsStore,
  ): void;

  // --- Toolbar ---

  /** Render a button for the bottom control bar (activation toggle). */
  renderToolbarButton?(
    myState: ModuleStateEnvelope | null,
    toggle: () => void,
    streamsStore: StreamsStore,
  ): TemplateResult;
}
