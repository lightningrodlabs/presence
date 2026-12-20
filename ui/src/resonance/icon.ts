import { svg, type SVGTemplateResult } from 'lit';
import { unsafeSVG } from 'lit/directives/unsafe-svg.js';
import {
  Activity, Ban, Check, ChevronDown, ChevronLeft, Clock, Ellipsis, Eye, FileText, Hand,
  Hash, LayoutGrid, Layers, Link2, Lock, LogIn, Maximize, Minimize2, MessageSquare, Mic, MicOff,
  Paperclip, Phone, PhoneOff, Plus, RefreshCw, ScreenShare, Search, Send, Settings,
  Timer, Users, Video, VideoOff, VolumeX, X,
} from 'lucide';

type IconNode = [tag: string, attrs: Record<string, string | number | undefined>][];

/** The design's canvas icon names (Style-sheet-2, section 8) and their Lucide icons. */
const ICONS = {
  phone: Phone, leave: PhoneOff, video: Video, videooff: VideoOff, mic: Mic, micoff: MicOff,
  hand: Hand, chat: MessageSquare, more: Ellipsis, search: Search, plus: Plus,
  settings: Settings, back: ChevronLeft, chev: ChevronDown, x: X, users: Users,
  layers: Layers, lock: Lock, hash: Hash, door: LogIn, send: Send, clip: Paperclip,
  share: ScreenShare, link: Link2, file: FileText, check: Check, refresh: RefreshCw,
  maximize: Maximize, minimize: Minimize2, clock: Clock, timer: Timer, volx: VolumeX, ban: Ban,
  grid: LayoutGrid, eye: Eye, activity: Activity,
} satisfies Record<string, IconNode>;

export type RzIconName = keyof typeof ICONS;

/** One Lucide icon at the design's 1.8 stroke, `currentColor`, 24 grid. */
export function rzIcon(name: RzIconName, size: number): SVGTemplateResult {
  const node: IconNode = ICONS[name];
  const children = node.map(([tag, attrs]) => {
    const a = Object.entries(attrs)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => `${k}="${String(v).replace(/"/g, '&quot;')}"`)
      .join(' ');
    return `<${tag} ${a}></${tag}>`;
  });
  return svg`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${unsafeSVG(children.join(''))}</svg>`;
}

/**
 * TEMPORARY mark for the Resonance skin: three concentric arcs radiating
 * from a dot, stroke `--accent` at the design's 1.8 width, on transparent.
 * Inline so no asset file is added; replace when the real mark exists. The
 * Tauri app icon is not changed (one binary serves both skins).
 */
export function rzLogo(size: number): SVGTemplateResult {
  return svg`<svg class="rz-logo" xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="var(--accent, #a8c69a)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="12" r="1.2" fill="var(--accent, #a8c69a)"></circle><path d="M9.5 7.5a6.4 6.4 0 0 1 0 9"></path><path d="M13.5 4.5a10.6 10.6 0 0 1 0 15"></path><path d="M17.5 2a14.6 14.6 0 0 1 0 20"></path></svg>`;
}
