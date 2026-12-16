// The list of members offered while a user types `@`. It holds no state: the
// input gives it the candidates and the selected row, and takes the pick from
// the `pick` event. Behavior follows the popup of Moss
// `src/renderer/src/groups/elements/foyer-input.ts` at 3ae5522c.

import { css, html, LitElement, nothing } from 'lit';
import { customElement, property } from 'lit/decorators.js';
import { localized, msg } from '@lit/localize';
import { decodeHashFromBase64 } from '@holochain/client';

import '../../lobby/agent-avatar';
import type { MentionMember } from '../hearth-mentions.js';

@localized()
@customElement('hearth-mention-popup')
export class HearthMentionPopup extends LitElement {
  @property({ attribute: false })
  candidates: MentionMember[] = [];

  @property({ type: Number })
  selected = 0;

  render() {
    if (this.candidates.length === 0) return nothing;
    const selected = Math.min(this.selected, this.candidates.length - 1);
    return html`
      <div class="mention-popup" role="listbox" aria-label=${msg('Mention a member')}>
        ${this.candidates.map(
          (member, i) => html`
            <div
              class="mention-option ${i === selected ? 'selected' : ''}"
              role="option"
              aria-selected=${i === selected ? 'true' : 'false'}
              @mousedown=${(e: MouseEvent) => {
                // Keep the focus, and with it the caret, in the text.
                e.preventDefault();
                this.dispatchEvent(new CustomEvent('pick', { detail: member }));
              }}
            >
              <agent-avatar
                disable-copy=${true}
                .size=${20}
                .agentPubKey=${decodeHashFromBase64(member.agent)}
              ></agent-avatar>
              <span class="mention-name">${member.nickname}</span>
            </div>
          `,
        )}
      </div>
      <div class="visually-hidden" aria-live="polite">${this.candidates[selected].nickname}</div>
    `;
  }

  static styles = css`
    .mention-popup {
      position: absolute;
      bottom: 100%;
      left: 5px;
      right: 5px;
      z-index: 2;
      max-height: 240px;
      overflow-y: auto;
      border-radius: 8px;
      padding: 4px;
      background: #0e142c;
      color: #fff;
      box-shadow: 0 4px 12px #0008;
    }
    .mention-option {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 4px 6px;
      border-radius: 6px;
      cursor: pointer;
    }
    .mention-option.selected,
    .mention-option:hover {
      background: #17529f;
    }
    .mention-name {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .visually-hidden {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  `;
}

declare global {
  interface HTMLElementTagNameMap {
    'hearth-mention-popup': HearthMentionPopup;
  }
}
