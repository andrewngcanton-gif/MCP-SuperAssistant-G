import type { AdapterPlugin, ChipAnchors } from '../plugins/plugin-types';
import { createLogger } from '@extension/shared/lib/logger';
import { subscribeI18n, t } from '@extension/shared';
import { cancelAistudioSubmission } from '../render_prescript/src/provenance/aistudioTurnGate';
import {
  getCurrentConversationSessionId,
  isFirstTurnIdMigration,
  isSameConversationContext,
} from '../render_prescript/src/provenance/conversationRoute';
import { readEditableText } from '../render_prescript/src/provenance/geminiControls';
import { useToolStore } from '../stores/tool.store';
import { generateBrowserPrimer } from '../components/sidebar/Instructions/instructionGeneratorCompact';
import { telemetry } from '../utils/telemetry';

const logger = createLogger('InputChips');

// Set true the first time an 'instructions' chip is flushed this page session. Once the model has
// the full instructions, the browser primer is redundant, so we suppress it for the rest of the session.
let instructionsFlushedThisSession = false;

// Per-host refinements over the sampled theme (font/radius only — same idea as render_prescript's
// HOST_OVERRIDES). Sampling is the base; these beat the sampled defaults where a host clashes.
const CHIP_HOST_OVERRIDES: Record<string, { font?: string; radius?: string }> = {
  'gemini.google.com': { font: "'Google Sans', Roboto, sans-serif", radius: '14px' },
  'aistudio.google.com': { font: "'Google Sans', Roboto, sans-serif", radius: '12px' },
  'www.perplexity.ai': { font: "'FK Grotesk Neue', ui-sans-serif, sans-serif", radius: '10px' },
  'perplexity.ai': { font: "'FK Grotesk Neue', ui-sans-serif, sans-serif", radius: '10px' },
  'openrouter.ai': { radius: '8px' },
};

// --- host color sampling (native theming) -------------------------------
// ponytail: naive rgb(a) parser — getComputedStyle always returns rgb()/rgba(), never hex/hsl.
function parseColor(c: string): [number, number, number, number] | null {
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const parts = m[1].split(',').map(s => parseFloat(s.trim()));
  if (parts.length < 3 || parts.some(n => Number.isNaN(n))) return null;
  return [parts[0], parts[1], parts[2], parts[3] ?? 1];
}

/** Walk up from el until a non-transparent background is found; returns an rgb() string. */
function resolveBackground(el: HTMLElement | null): string | null {
  let node: HTMLElement | null = el;
  for (let i = 0; node && i < 12; i++) {
    const parsed = parseColor(getComputedStyle(node).backgroundColor);
    if (parsed && parsed[3] > 0.05) return `rgb(${parsed[0]}, ${parsed[1]}, ${parsed[2]})`;
    node = node.parentElement;
  }
  return null;
}

function isDarkColor([r, g, b]: [number, number, number, number]): boolean {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
}

/** Nudge a color toward white (percent > 0) or black (percent < 0). */
function shift(rgb: [number, number, number, number], percent: number): string {
  const f = (c: number) => (percent >= 0 ? c + (255 - c) * (percent / 100) : c * (1 + percent / 100));
  return `rgb(${Math.round(f(rgb[0]))}, ${Math.round(f(rgb[1]))}, ${Math.round(f(rgb[2]))})`;
}

export type ChipSource = 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';

interface Chip {
  id: string;
  label: string;
  customLabel?: string;
  text: string;
  source: ChipSource;
  href?: string;
  sessionId?: number | null;
  /** Internal marker for recovery payloads that must not duplicate or leak across conversations. */
  key?: string;
}

interface CaptureOptions {
  targetElement?: HTMLElement;
  source?: ChipSource;
  label?: string;
  key?: string;
}

/** Derive a human label for a chip from its source hint, falling back to text heuristics. */
function labelFor(source: ChipSource | undefined, text: string): string {
  switch (source) {
    case 'instructions':
      return t('chips.mcpInstructions');
    case 'tool-result': {
      const m = text.match(/<function_result call_id="(\d+)"/);
      return m ? t('chips.toolResultWithId', { id: m[1] }) : t('chips.toolResult');
    }
    case 'capture': {
      const m = text.match(/^Page: (.+)$/m);
      return m ? m[1].slice(0, 40) : t('chips.capturedPage');
    }
    case 'tab-content':
      return t('chips.browserTabs');
    case 'unknown':
    default: {
      // Heuristic chain (sidebar + render_prescript callers can't pass a source).
      const trimmed = text.trimStart();
      const fr = trimmed.match(/^<function_result\b[^>]*call_id="([^"]+)"/);
      if (fr) return t('chips.toolResultWithId', { id: fr[1] });
      if (/^<function_result\b[^>]*>/.test(trimmed)) return t('chips.toolResult');
      const lower = text.toLowerCase();
      if (
        lower.includes('[start fresh session from here]') ||
        lower.includes('[superassistant operational instructions]') ||
        lower.includes('[superassistant tools') ||
        lower.includes('i installed the mcp superassistant browser extension') ||
        /<system>\s*you (?:have real tools via mcp superassistant|are superassistant)\b/i.test(text)
      ) {
        return t('chips.mcpInstructions');
      }
      if (lower.includes('[mcp superassistant reminder]')) {
        return t('chips.mcpReminder');
      }
      const tabs = text.match(/^Attached (\d+) browser tabs?/);
      if (tabs) {
        return t(tabs[1] === '1' ? 'chips.browserTabSingle' : 'chips.browserTabPlural', { count: tabs[1] });
      }
      return t('chips.injectedText');
    }
  }
}

function formatCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

const ICONS: Record<ChipSource, string> = {
  instructions:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="6" x2="20" y2="6"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/><circle cx="9" cy="6" r="2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="8" cy="18" r="2" fill="currentColor" stroke="none"/></svg>',
  'tool-result':
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="5 8 9 12 5 16"/><line x1="12" y1="16" x2="18" y2="16"/></svg>',
  'tab-content':
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18"/></svg>',
  capture:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3"/></svg>',
  unknown:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8.5l-9.2 9.2a4 4 0 0 1-5.7-5.7L15 3.2a2.5 2.5 0 0 1 3.5 3.5L9.4 15.8a1 1 0 0 1-1.4-1.4l8-8"/></svg>',
};

const EYE_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>';

// rgb triples so CSS can tint them: rgb(var(--accent) / <alpha>).
const ACCENTS: Record<ChipSource, string> = {
  instructions: '99 102 241', // indigo
  'tool-result': '16 185 129', // emerald
  'tab-content': '14 165 233', // sky
  capture: '245 158 11', // amber
  unknown: '100 116 139', // slate
};

// Defaults are neutral light-theme values; the sampled host tokens (--host-*, --chip-*) set on the
// shadow host at mount override them so chips read as the site's own attachment pills. The per-kind
// accent survives only in the roundel + a 2px inset left hint.
const CHIP_STYLES = `
  :host {
    display: block;
    width: 100%;
    min-width: 0;
    flex-shrink: 0;
    grid-column: 1 / -1;
    --host-font: system-ui, -apple-system, sans-serif;
    --host-font-size: 13px;
    --host-fg: #1f1f1f;
    --host-radius: 10px;
    --chip-bg: #f1f3f4;
    --chip-bg-hover: #e8eaed;
    --chip-border: rgba(0, 0, 0, 0.14);
    --chip-muted: rgba(0, 0, 0, 0.55);
  }
  .bar {
    display: flex; flex-wrap: nowrap; align-items: center; gap: 6px; padding: 4px 0;
    max-width: 100%; min-width: 0; overflow-x: auto; overflow-y: hidden;
    scrollbar-width: thin; position: relative; box-sizing: border-box;
  }
  .chip {
    display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; max-width: 210px;
    font-family: var(--host-font);
    border-radius: var(--host-radius); padding: 3px 6px 3px 5px; cursor: pointer;
    border: 1px solid var(--chip-border);
    background: var(--chip-bg); color: var(--host-fg);
    box-shadow: inset 2px 0 0 rgb(var(--accent) / 0.55);
    transition: background 150ms ease, border-color 150ms ease, box-shadow 150ms ease;
  }
  .chip:hover {
    background: var(--chip-bg-hover);
    box-shadow: inset 2px 0 0 rgb(var(--accent) / 0.85), 0 1px 4px rgba(0, 0, 0, 0.12);
  }
  .chip-roundel {
    display: inline-flex; align-items: center; justify-content: center;
    width: 22px; height: 22px; flex-shrink: 0; border-radius: 999px;
    background: rgb(var(--accent) / 0.16); color: rgb(var(--accent));
  }
  .chip-roundel svg { width: 14px; height: 14px; display: block; }
  .chip-text { display: flex; flex-direction: column; min-width: 0; line-height: 1.2; }
  .chip-label {
    font-size: min(var(--host-font-size), 12px); font-weight: 500; color: var(--host-fg);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .chip-detail { font-size: 10px; color: var(--chip-muted); }
  .chip-eye, .chip-x {
    display: inline-flex; align-items: center; justify-content: center;
    width: 18px; height: 18px; flex-shrink: 0; border-radius: 999px;
    color: var(--chip-muted); cursor: pointer;
    transition: opacity 150ms ease, background 150ms ease, color 150ms ease;
  }
  .chip-eye { opacity: 0; }
  .chip:hover .chip-eye { opacity: 1; }
  .chip-eye svg { width: 14px; height: 14px; display: block; }
  .chip-eye:hover, .chip-x:hover { background: rgb(var(--accent) / 0.18); color: rgb(var(--accent)); }
  .chip-x { font-size: 15px; font-weight: 700; line-height: 1; opacity: 0.55; }
  .chip:hover .chip-x { opacity: 1; }
`;

// The preview lives in a SEPARATE host appended to document.body (position:fixed relative to
// the viewport) — the chip bar host is prepended into the site's input container, which on
// Gemini clips overflow, so a popover rendered there never paints.
const OVERLAY_STYLES = `
  :host {
    --host-font: system-ui, -apple-system, sans-serif;
    --host-fg: #1f1f1f;
    --host-radius: 10px;
    --chip-bg: #f1f3f4;
    --chip-border: rgba(0, 0, 0, 0.14);
    --chip-muted: rgba(0, 0, 0, 0.55);
    --popover-bg: #ffffff;
  }
  .preview {
    position: fixed; z-index: 2147483646; max-width: 440px;
    border-radius: max(var(--host-radius), 10px); overflow: hidden;
    border: 1px solid var(--chip-border);
    background: var(--popover-bg); color: var(--host-fg);
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.22);
    font-family: var(--host-font);
  }
  .preview-header {
    display: flex; align-items: center; gap: 8px; padding: 8px 10px;
    border-bottom: 1px solid var(--chip-border);
    background: var(--chip-bg);
  }
  .preview-roundel {
    display: inline-flex; align-items: center; justify-content: center;
    width: 22px; height: 22px; flex-shrink: 0; border-radius: 999px;
    background: rgb(var(--accent) / 0.16); color: rgb(var(--accent));
  }
  .preview-roundel svg { width: 14px; height: 14px; display: block; }
  .preview-title { font-size: 12px; font-weight: 600; color: var(--host-fg); }
  .preview-count { font-size: 11px; color: var(--chip-muted); }
  .preview-close {
    margin-left: auto; display: inline-flex; align-items: center; justify-content: center;
    width: 20px; height: 20px; border-radius: 999px;
    font-size: 15px; font-weight: 700; line-height: 1;
    color: var(--chip-muted); cursor: pointer; transition: background 150ms ease, color 150ms ease;
  }
  .preview-close:hover { background: rgb(var(--accent) / 0.18); color: rgb(var(--accent)); }
  .preview-body {
    max-height: 240px; overflow: auto; white-space: pre-wrap;
    font: 12px monospace; padding: 10px; color: var(--host-fg);
  }
`;

/**
 * Pure decision for the Enter interception. Kept as a standalone export so cell/unit tests can
 * cover the conditions without pretending jsdom can synthesize a trusted user key event.
 * Only a plain Enter inside the composer submits; Shift+Enter, modifier chords and IME
 * composition keep their native behaviour. AI Studio also sends on Ctrl+Enter, so its caller may
 * opt in to that one chord; every other host keeps the plain-Enter rule.
 */
export function isChipSubmitEnter(
  event: Pick<KeyboardEvent, 'isTrusted' | 'key' | 'ctrlKey' | 'shiftKey' | 'metaKey' | 'altKey' | 'isComposing' | 'keyCode'>,
  options?: { allowCtrl?: boolean },
): boolean {
  return event.isTrusted
    && event.key === 'Enter'
    && (options?.allowCtrl === true || !event.ctrlKey)
    && !event.shiftKey
    && (options?.allowCtrl === true ? !(event.ctrlKey && event.metaKey) : !event.metaKey)
    && !event.altKey
    && !event.isComposing
    && event.keyCode !== 229;
}

class InputChipManager {
  private chips: Chip[] = [];
  private adapter: AdapterPlugin | null = null;
  private flushing = false;
  private sending = false;
  private host: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private bar: HTMLElement | null = null;
  private overlayHost: HTMLElement | null = null;
  private overlayShadow: ShadowRoot | null = null;
  private watchdog: number | null = null;
  private listenersAttached = false;
  private listenerHost: Window | Document | null = null;
  private openPreviewChipId: string | null = null;
  private themeVars: Record<string, string> = {};
  /** Monotonic epoch bumped on teardown or adapter switch so stale async flushes never mutate a newer session. */
  private sessionEpoch = 0;
  /** Monotonic identifier for the currently active flushBeforeSubmit call. */
  private activeFlushId = 0;
  /** Identifies the exact insertText(payload) invocation issued by flushBeforeSubmit and whether it is a new write or a confirm-only check. */
  private activeFlushCall: {
    id: number;
    adapter: AdapterPlugin;
    payload: string;
    mode: 'write' | 'confirm';
  } | null = null;
  /**
   * Tracks chips already handed to adapter.insertText() in an unconfirmed (failed/timed-out) flush
   * within the same conversation/editor so retries confirm that batch first and only append newly
   * captured chips instead of re-sending the whole batch.
   */
  private pendingUnconfirmedBatch: {
    epoch: number;
    adapter: AdapterPlugin;
    input: HTMLElement | null;
    href: string;
    sessionId: number | null;
    chips: Chip[];
    payload: string;
  } | null = null;

  constructor() {
    subscribeI18n(() => {
      if (this.chips.length > 0 && this.bar) {
        this.renderBar();
      }
    });
  }

  /** Called from pilot insertText. Returns true if the payload was captured as a chip (→ caller returns early). */
  tryCapture(adapter: AdapterPlugin, text: string, options?: CaptureOptions): boolean {
    if (
      this.flushing &&
      this.activeFlushCall?.adapter === adapter &&
      this.activeFlushCall?.payload === text &&
      !options?.source &&
      !options?.targetElement &&
      !options?.label &&
      !options?.key
    ) {
      return false;
    }
    const anchors = adapter.getChipAnchors?.();
    if (!anchors) return false;
    // Defensive: an explicit non-input target means a caller wants a specific element — leave it raw.
    if (options?.targetElement && options.targetElement !== anchors.input && !anchors.input.contains(options.targetElement)) {
      return false;
    }
    const nowHref = typeof window !== 'undefined' ? window.location.href : '';
    const nowSessionId = getCurrentConversationSessionId();
    if (this.adapter && this.adapter !== adapter) {
      this.sessionEpoch++;
      this.pendingUnconfirmedBatch = null;
    } else if (
      this.pendingUnconfirmedBatch &&
      !isSameConversationContext(this.pendingUnconfirmedBatch.href, nowHref, this.pendingUnconfirmedBatch.sessionId)
    ) {
      this.pendingUnconfirmedBatch = null;
    }
    this.chips.push({
      id: crypto.randomUUID(),
      label: options?.label ?? labelFor(options?.source, text),
      customLabel: options?.label,
      text,
      source: options?.source ?? 'unknown',
      href: nowHref,
      sessionId: nowSessionId,
      key: options?.key,
    });
    this.adapter = adapter;
    this.ensureUI(anchors);
    this.ensureListeners();
    this.ensureWatchdog();
    telemetry('chip');
    return true;
  }

  /**
   * Returns `'write'` or `'confirm'` only for the exact adapter.insertText(payload) call
   * currently issued by flushBeforeSubmit; returns `null` for all other callers.
   * Adapters use `'confirm'` to verify an already-dispatched batch without ever dispatching a new paste.
   */
  getActiveFlushCallMode(adapter: AdapterPlugin, text: string): 'write' | 'confirm' | null {
    if (
      !this.flushing ||
      this.activeFlushCall?.adapter !== adapter ||
      this.activeFlushCall?.payload !== text
    ) {
      return null;
    }
    return this.activeFlushCall.mode;
  }

  /** True only for the exact adapter.insertText(payload) invocation issued by flushBeforeSubmit. */
  isCurrentFlushCall(adapter: AdapterPlugin, text: string): boolean {
    return this.getActiveFlushCallMode(adapter, text) !== null;
  }

  /** True while flushBeforeSubmit is actively writing composed chip text into the adapter. */
  isFlushing(): boolean {
    return this.flushing;
  }

  /** True while payloads are waiting to be merged on the next send. */
  hasPendingChips(): boolean {
    return this.chips.length > 0;
  }

  /** Pending payload sources, used to tell a recovery merge from an unrelated user draft. */
  pendingChipSources(): ChipSource[] {
    return this.chips.map(chip => chip.source);
  }

  hasChipKey(key: string): boolean {
    return this.chips.some(chip => chip.key === key);
  }

  removeChipsByKey(key: string): number {
    return this.removeMatchingChips(chip => chip.key === key);
  }

  /** Called from pilot submitForm (first line). Merges chips into the input via raw insertText, clears them, settles 300ms. */
  async flushBeforeSubmit(adapter: AdapterPlugin): Promise<boolean> {
    if (!this.chips.length || adapter !== this.adapter) return true;

    const flushId = ++this.activeFlushId;
    const flushEpoch = this.sessionEpoch;
    const flushInput = adapter.getChipAnchors?.()?.input ?? null;
    const flushHref = typeof window !== 'undefined' ? window.location.href : '';
    const flushSessionId = getCurrentConversationSessionId();

    const stillOwnsConversation = (): boolean => {
      if (this.sessionEpoch !== flushEpoch || this.adapter !== adapter) return false;
      const nowHref = typeof window !== 'undefined' ? window.location.href : '';
      return isSameConversationContext(flushHref, nowHref, flushSessionId);
    };

    // Determine whether an earlier unconfirmed batch still belongs to this exact conversation/editor
    // and partition any newly captured chips so only unwritten chips are appended after confirmation.
    const unconfirmed = this.pendingUnconfirmedBatch;
    const canReuseUnconfirmed =
      !!unconfirmed &&
      unconfirmed.epoch === flushEpoch &&
      unconfirmed.adapter === adapter &&
      unconfirmed.input !== null &&
      unconfirmed.input.isConnected &&
      unconfirmed.input === flushInput &&
      isSameConversationContext(unconfirmed.href, flushHref, unconfirmed.sessionId) &&
      unconfirmed.chips.length > 0 &&
      unconfirmed.chips.every(u => this.chips.some(c => c.id === u.id));

    let alreadyDispatched: Chip[] = [];
    let alreadyDispatchedPayload = '';
    let unwrittenNewChips: Chip[] = [];

    if (canReuseUnconfirmed && unconfirmed) {
      const dispatchedIds = new Set(unconfirmed.chips.map(c => c.id));
      alreadyDispatched = unconfirmed.chips;
      alreadyDispatchedPayload = unconfirmed.payload;
      unwrittenNewChips = this.chips.filter(c => !dispatchedIds.has(c.id));
    } else {
      this.pendingUnconfirmedBatch = null;
      unwrittenNewChips = this.chips.slice();
    }

    const flushChipIds = new Set([...alreadyDispatched, ...unwrittenNewChips].map(c => c.id));
    this.chips = this.chips.filter(c => !flushChipIds.has(c.id));
    this.renderBar(); // bar empties immediately for the chips being flushed

    const restoreIfStillSameConversation = (
      chipsToRestore: Chip[],
      nextUnconfirmed: { chips: Chip[]; payload: string } | null,
    ): void => {
      if (!stillOwnsConversation()) {
        logger.debug('Skipping chip restore: conversation or session changed during async flush');
        return;
      }
      const existingIds = new Set(this.chips.map(c => c.id));
      this.chips = [
        ...chipsToRestore.filter(c => !existingIds.has(c.id)),
        ...this.chips,
      ];
      this.pendingUnconfirmedBatch = nextUnconfirmed
        ? {
            epoch: flushEpoch,
            adapter,
            input: flushInput,
            href: flushHref,
            sessionId: flushSessionId,
            chips: nextUnconfirmed.chips,
            payload: nextUnconfirmed.payload,
          }
        : null;
      const anchors = adapter.getChipAnchors?.();
      if (anchors && this.chips.length) {
        this.ensureUI(anchors);
        this.ensureListeners();
        this.ensureWatchdog();
      } else {
        this.renderBar();
      }
    };

    this.flushing = true;
    try {
      if (alreadyDispatched.length > 0) {
        this.activeFlushCall = { id: flushId, adapter, payload: alreadyDispatchedPayload, mode: 'confirm' };
        const okDispatched = await adapter.insertText?.(alreadyDispatchedPayload);
        if (okDispatched === false) {
          logger.error('Chip flush confirmation returned false; restoring unconfirmed batch if still in same conversation');
          restoreIfStillSameConversation(
            [...alreadyDispatched, ...unwrittenNewChips],
            { chips: alreadyDispatched, payload: alreadyDispatchedPayload },
          );
          return false;
        }
        this.pendingUnconfirmedBatch = null;
        if (alreadyDispatched.some(c => c.source === 'instructions')) instructionsFlushedThisSession = true;

        if (!stillOwnsConversation()) {
          return false;
        }

        if (unwrittenNewChips.length > 0) {
          const continuationPayload = this.composeContinuationPayload(unwrittenNewChips);
          this.activeFlushCall = { id: flushId, adapter, payload: continuationPayload, mode: 'write' };
          const okNew = await adapter.insertText?.(continuationPayload);
          if (okNew === false) {
            logger.error('New-chip continuation insertText returned false; restoring only unwritten chips');
            restoreIfStillSameConversation(unwrittenNewChips, {
              chips: unwrittenNewChips,
              payload: continuationPayload,
            });
            return false;
          }
          if (unwrittenNewChips.some(c => c.source === 'instructions')) instructionsFlushedThisSession = true;
        }
      } else {
        const payload = this.composePayload(unwrittenNewChips);
        this.activeFlushCall = { id: flushId, adapter, payload, mode: 'write' };
        const ok = await adapter.insertText?.(payload);
        if (ok === false) {
          logger.error('Chip flush insertText returned false; restoring chips if still in same conversation');
          restoreIfStillSameConversation(unwrittenNewChips, {
            chips: unwrittenNewChips,
            payload,
          });
          return false;
        }
        this.pendingUnconfirmedBatch = null;
        if (unwrittenNewChips.some(c => c.source === 'instructions')) instructionsFlushedThisSession = true;
      }

      if (!stillOwnsConversation()) {
        return false;
      }

      await new Promise(r => setTimeout(r, 300));
    } finally {
      if (this.activeFlushId === flushId) {
        this.flushing = false;
      }
      if (this.activeFlushCall?.id === flushId) {
        this.activeFlushCall = null;
      }
    }

    if (stillOwnsConversation() && !this.chips.length) {
      if (!this.sending) this.removeListeners();
      this.stopWatchdog();
      this.removeUI();
    }
    return stillOwnsConversation();
  }

  /**
   * Compose the appended payload with a fixed, deterministic section order regardless of chip
   * insertion order. The user's typed text physically stays FIRST in the input (Lexical/Perplexity
   * can't be reliably cleared), so this is prefixed with a divider and appended after it via insertText.
   * Section order: 1) instructions, 2) browser primer (conditional), 3) context (tab-content then
   * capture), 4) tool-results. Within a section: insertion order.
   */
  private composeBody(flushed: Chip[]): string {
    const bySource = (s: ChipSource): Chip[] => flushed.filter(c => c.source === s);
    const sections: string[] = [];

    const instructions = bySource('instructions');
    if (instructions.length) sections.push(instructions.map(c => c.text).join('\n\n'));

    // Part 3: browser primer — only when the model got page/tab content but no instructions (this
    // flush and none earlier this session), so it knows the browser tools exist.
    const hasContext = flushed.some(c => c.source === 'tab-content' || c.source === 'capture');
    if (hasContext && !instructions.length && !instructionsFlushedThisSession) {
      const state = useToolStore.getState();
      const enabled = state.availableTools.filter(t => state.isToolEnabled(t.name));
      const primer = generateBrowserPrimer(enabled);
      if (primer) sections.push(primer);
    }

    const context = [...bySource('tab-content'), ...bySource('capture')];
    if (context.length) sections.push(context.map(c => `[Attached: ${c.label}]\n${c.text}`).join('\n\n'));

    const toolResults = bySource('tool-result');
    if (toolResults.length) sections.push(toolResults.map(c => c.text).join('\n\n'));

    // ponytail: 'unknown'-source chips aren't in the spec's 4 sections but must not be dropped —
    // append them last in insertion order.
    const other = bySource('unknown');
    if (other.length) sections.push(other.map(c => c.text).join('\n\n'));

    return sections.join('\n\n');
  }

  private composePayload(flushed: Chip[]): string {
    const body = this.composeBody(flushed);
    // Single neutral divider so the model can tell the typed query from the appended context.
    return body ? `\n\n---\n${body}` : '';
  }

  /** Continuation payload for newly arrived chips appended after an earlier batch already landed. */
  private composeContinuationPayload(flushed: Chip[]): string {
    const body = this.composeBody(flushed);
    return body ? `\n\n${body}` : '';
  }

  /** Migrate chips captured on `fromHref` to `toHref` (e.g. first-turn formal ID allocation). */
  migrateChipsHref(fromHref: string, toHref: string, sources?: ChipSource[]): void {
    if (!fromHref || !toHref || fromHref === toHref) return;
    for (const chip of this.chips) {
      if (chip.href === fromHref && (!sources || sources.includes(chip.source))) {
        chip.href = toHref;
      }
    }
  }

  /** Upgrade any first-turn landing-route tool-result chips to the newly assigned concrete URL. */
  migrateFirstTurnToolResultChips(currentHref: string): void {
    if (!currentHref) return;
    const currentSessionId = getCurrentConversationSessionId();
    for (const chip of this.chips) {
      if (
        chip.source === 'tool-result' &&
        chip.href &&
        (chip.sessionId === undefined ||
          chip.sessionId === null ||
          currentSessionId === null ||
          chip.sessionId === currentSessionId) &&
        isFirstTurnIdMigration(chip.href, currentHref)
      ) {
        chip.href = currentHref;
      }
    }
  }

  /** Migrate verified first-turn chips and drop stale tool-result chips from other conversations. */
  reconcileToolResultChips(currentHref: string = typeof window !== 'undefined' ? window.location.href : ''): void {
    if (!currentHref) return;
    this.migrateFirstTurnToolResultChips(currentHref);
    this.removeMatchingChips(
      chip =>
        (chip.source === 'tool-result' &&
          !!chip.href &&
          !isSameConversationContext(chip.href, currentHref, chip.sessionId)) ||
        (!!chip.key && !!chip.href && !isSameConversationContext(chip.href, currentHref, chip.sessionId)),
    );
  }

  /** Drop chips captured on a specific URL (optionally restricted to specific sources). */
  pruneChipsForHref(targetHref: string, sources?: ChipSource[]): number {
    if (!targetHref) return 0;
    return this.removeMatchingChips(
      chip =>
        (chip.href === targetHref && (!sources || sources.includes(chip.source))) ||
        (!!chip.key && chip.href === targetHref),
    );
  }

  /** Drop chips captured on any URL other than currentHref (optionally restricted to sources). */
  pruneChipsNotForHref(currentHref: string, sources?: ChipSource[]): number {
    if (!currentHref) return 0;
    return this.removeMatchingChips(
      chip =>
        (!!chip.href && chip.href !== currentHref && (!sources || sources.includes(chip.source))) ||
        (!!chip.key && !!chip.href && chip.href !== currentHref),
    );
  }

  private removeMatchingChips(predicate: (chip: Chip) => boolean): number {
    if (!this.chips.length) return 0;
    const before = this.chips.length;
    this.chips = this.chips.filter(chip => !predicate(chip));
    const removed = before - this.chips.length;
    if (!removed) return 0;
    if (this.pendingUnconfirmedBatch) {
      const remainingIds = new Set(this.chips.map(c => c.id));
      if (!this.pendingUnconfirmedBatch.chips.every(c => remainingIds.has(c.id))) {
        this.pendingUnconfirmedBatch = null;
      }
    }
    if (this.openPreviewChipId && !this.chips.some(c => c.id === this.openPreviewChipId)) {
      this.openPreviewChipId = null;
      this.removeOutsideClose();
    }
    if (!this.chips.length) {
      if (!this.flushing && !this.sending) {
        this.teardown();
      } else {
        this.renderBar();
      }
      return removed;
    }
    this.renderBar();
    return removed;
  }

  /** Called from pilot deactivate()/cleanup(): clears chips, removes UI + listeners + watchdog. */
  teardown(): void {
    this.sessionEpoch++;
    this.chips = [];
    this.pendingUnconfirmedBatch = null;
    this.activeFlushCall = null;
    this.openPreviewChipId = null;
    this.removeUI();
    this.removeListeners();
    this.stopWatchdog();
    this.adapter = null;
    this.flushing = false;
    this.sending = false;
  }

  // --- UI ---------------------------------------------------------------

  private ensureUI(anchors: ChipAnchors): void {
    if (!this.host) {
      const host = document.createElement('div');
      host.id = 'mcp-input-chips-host';
      const shadow = host.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = CHIP_STYLES;
      shadow.appendChild(style);
      const bar = document.createElement('div');
      bar.className = 'bar';
      shadow.appendChild(bar);
      this.host = host;
      this.shadow = shadow;
      this.bar = bar;
    }
    if (this.host.parentElement !== anchors.container) {
      anchors.container.prepend(this.host);
    }
    this.applyHostTheme(anchors);
    this.renderBar();
  }

  /**
   * Sample the host site's look from the input + its container and expose it as CSS custom props on
   * the chip host (which inherit into the shadow DOM). Runs only at mount / watchdog re-mount — no
   * polling. Theme (dark/light) comes from the sampled background luminance, NOT prefers-color-scheme,
   * because hosts force their own theme independent of the OS.
   */
  private applyHostTheme(anchors: ChipAnchors): void {
    if (!this.host) return;
    const csInput = getComputedStyle(anchors.input);
    const csContainer = getComputedStyle(anchors.container);

    const surfaceStr = resolveBackground(anchors.container) ?? resolveBackground(anchors.input) ?? 'rgb(255, 255, 255)';
    const surface = parseColor(surfaceStr) ?? [255, 255, 255, 1];
    const dark = isDarkColor(surface);
    const fgStr = csInput.color || csContainer.color || (dark ? 'rgb(227, 227, 227)' : 'rgb(31, 31, 31)');
    const fg = parseColor(fgStr) ?? (dark ? [227, 227, 227, 1] : [31, 31, 31, 1]);

    let font = csInput.fontFamily || csContainer.fontFamily || 'system-ui, -apple-system, sans-serif';
    const fontSize = csInput.fontSize && csInput.fontSize !== '0px' ? csInput.fontSize : '13px';
    // Containers are often full pills (9999px); clamp so chips read as rounded rects, not lozenges.
    const rawRadius = parseFloat(csContainer.borderRadius) || 0;
    let radius = `${Math.min(Math.max(rawRadius, 6), 14)}px`;

    const override = CHIP_HOST_OVERRIDES[location.hostname];
    if (override?.font) font = override.font;
    if (override?.radius) radius = override.radius;

    this.themeVars = {
      '--host-font': font,
      '--host-font-size': fontSize,
      '--host-fg': fgStr,
      '--host-surface': surfaceStr,
      '--host-radius': radius,
      '--chip-bg': shift(surface, dark ? 6 : -6),
      '--chip-bg-hover': shift(surface, dark ? 12 : -11),
      '--chip-border': `rgba(${fg[0]}, ${fg[1]}, ${fg[2]}, 0.14)`,
      '--chip-muted': `rgba(${fg[0]}, ${fg[1]}, ${fg[2]}, 0.62)`,
      '--popover-bg': shift(surface, dark ? 8 : 0),
    };
    this.applyThemeVars(this.host);
    if (this.overlayHost) this.applyThemeVars(this.overlayHost);
  }

  private applyThemeVars(el: HTMLElement): void {
    for (const [k, v] of Object.entries(this.themeVars)) el.style.setProperty(k, v);
  }

  private renderBar(): void {
    if (!this.bar) return;
    if (this.openPreviewChipId && !this.chips.some(c => c.id === this.openPreviewChipId)) {
      this.openPreviewChipId = null;
      this.removeOutsideClose();
    }
    this.bar.textContent = '';
    for (const chip of this.chips) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'chip';
      pill.dataset.chipId = chip.id;
      pill.style.setProperty('--accent', ACCENTS[chip.source]);
      pill.setAttribute('aria-haspopup', 'dialog');
      pill.setAttribute('aria-expanded', String(this.openPreviewChipId === chip.id));

      const roundel = document.createElement('span');
      roundel.className = 'chip-roundel';
      roundel.innerHTML = ICONS[chip.source];
      pill.appendChild(roundel);

      const text = document.createElement('span');
      text.className = 'chip-text';
      const displayLabel = chip.customLabel ?? labelFor(chip.source, chip.text);
      const label = document.createElement('span');
      label.className = 'chip-label';
      label.textContent = displayLabel;
      const detail = document.createElement('span');
      detail.className = 'chip-detail';
      detail.textContent = t('chips.charsCount', { count: formatCount(chip.text.length) });
      text.appendChild(label);
      text.appendChild(detail);
      pill.appendChild(text);

      // Eye affordance: fades in on hover, opens the same preview as clicking the pill.
      const eye = document.createElement('span');
      eye.className = 'chip-eye';
      eye.setAttribute('role', 'button');
      eye.setAttribute('aria-label', t('chips.previewTooltip'));
      eye.innerHTML = EYE_ICON;
      eye.addEventListener('click', e => {
        e.stopPropagation();
        this.togglePreview(chip.id);
      });
      pill.appendChild(eye);

      // span[role=button] rather than a nested <button> (invalid HTML) — same accessible action.
      const x = document.createElement('span');
      x.className = 'chip-x';
      x.setAttribute('role', 'button');
      x.setAttribute('aria-label', t('chips.removeTooltip', { label: displayLabel }));
      x.textContent = '×';
      x.addEventListener('click', e => {
        e.stopPropagation();
        this.removeChip(chip.id);
      });
      pill.appendChild(x);

      pill.addEventListener('click', e => {
        e.stopPropagation();
        this.togglePreview(chip.id);
      });
      this.bar.appendChild(pill);
    }
    this.renderPreview();
  }

  /** Draft currently in the adapter's native editor, or null when the composer is gone. */
  private readNativeDraft(): string | null {
    const input = this.adapter?.getChipAnchors?.()?.input;
    if (!input) return null;
    return readEditableText(input);
  }

  /**
   * After a failed submit: if the composer was replaced/removed before the merged payload
   * survived, put the same pending chips back so the user can retry. If the payload is already
   * in the editor (the common "merge succeeded, send did not" case), leave the chips consumed —
   * restoring them would make a later send carry the same instructions twice.
   */
  private restoreChipsIfPayloadLost(pending: Chip[]): void {
    if (this.chips.length || !pending.length || !this.adapter) return;
    const draft = this.readNativeDraft();
    const normalizedDraft = draft?.replace(/\r\n?/g, '\n');
    if (normalizedDraft != null && pending.every(chip => normalizedDraft.includes(chip.text.replace(/\r\n?/g, '\n')))) return;

    this.chips = pending;
    this.ensureWatchdog();
    const anchors = this.adapter.getChipAnchors?.();
    if (anchors) {
      this.ensureUI(anchors);
      this.ensureListeners();
    }
    this.renderBar();
  }

  private renderPreview(): void {
    this.overlayShadow?.querySelector('.preview')?.remove();
    if (!this.openPreviewChipId) {
      this.removeOverlay();
      return;
    }
    const chip = this.chips.find(c => c.id === this.openPreviewChipId);
    const pill = this.bar?.querySelector<HTMLElement>(`[data-chip-id="${this.openPreviewChipId}"]`);
    if (!chip || !pill) return;
    this.ensureOverlay();
    const dialog = document.createElement('div');
    dialog.className = 'preview';
    dialog.setAttribute('role', 'dialog');
    dialog.style.setProperty('--accent', ACCENTS[chip.source]);

    const header = document.createElement('div');
    header.className = 'preview-header';
    const roundel = document.createElement('span');
    roundel.className = 'preview-roundel';
    roundel.innerHTML = ICONS[chip.source];
    const title = document.createElement('span');
    title.className = 'preview-title';
    title.textContent = chip.customLabel ?? labelFor(chip.source, chip.text);
    const count = document.createElement('span');
    count.className = 'preview-count';
    count.textContent = t('chips.charsCount', { count: formatCount(chip.text.length) });
    const close = document.createElement('span');
    close.className = 'preview-close';
    close.setAttribute('role', 'button');
    close.setAttribute('aria-label', t('chips.closePreviewTooltip'));
    close.textContent = '×';
    close.addEventListener('click', e => {
      e.stopPropagation();
      this.togglePreview(chip.id);
    });
    header.append(roundel, title, count, close);

    const body = document.createElement('div');
    body.className = 'preview-body';
    body.textContent = chip.text;

    dialog.append(header, body);
    this.overlayShadow!.appendChild(dialog);
    this.positionPreview(dialog, pill.getBoundingClientRect());
  }

  /** Place the fixed-positioned popover above the chip if it fits, else below; clamp to viewport. */
  private positionPreview(dialog: HTMLElement, anchor: DOMRect): void {
    const margin = 8;
    const gap = 4;
    const { width, height } = dialog.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    let left = Math.min(anchor.left, vw - width - margin);
    left = Math.max(margin, left);

    const spaceAbove = anchor.top;
    const spaceBelow = vh - anchor.bottom;
    let top =
      spaceAbove >= height + gap || spaceAbove >= spaceBelow
        ? anchor.top - height - gap
        : anchor.bottom + gap;
    top = Math.max(margin, Math.min(top, vh - height - margin));

    dialog.style.left = `${left}px`;
    dialog.style.top = `${top}px`;
  }

  private ensureOverlay(): void {
    if (this.overlayHost) return;
    const host = document.createElement('div');
    host.id = 'mcp-input-chips-overlay';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = OVERLAY_STYLES;
    shadow.appendChild(style);
    document.body.appendChild(host);
    this.overlayHost = host;
    this.overlayShadow = shadow;
    this.applyThemeVars(host); // inherit the same sampled tokens as the chip bar
  }

  private removeOverlay(): void {
    this.overlayHost?.remove();
    this.overlayHost = null;
    this.overlayShadow = null;
  }

  private togglePreview(chipId: string): void {
    this.openPreviewChipId = this.openPreviewChipId === chipId ? null : chipId;
    if (this.openPreviewChipId) this.ensureOutsideClose();
    else this.removeOutsideClose();
    this.renderBar();
  }

  private removeChip(chipId: string): void {
    this.chips = this.chips.filter(c => c.id !== chipId);
    if (this.pendingUnconfirmedBatch?.chips.some(c => c.id === chipId)) {
      this.pendingUnconfirmedBatch = null;
    }
    if (this.openPreviewChipId === chipId) {
      this.openPreviewChipId = null;
      this.removeOutsideClose();
    }
    if (!this.chips.length) {
      this.teardown();
      return;
    }
    this.renderBar();
  }

  private removeUI(): void {
    this.removeOutsideClose();
    this.removeOverlay();
    this.host?.remove();
    this.host = null;
    this.shadow = null;
    this.bar = null;
  }

  // --- outside-click close for preview ----------------------------------

  private outsideClose = (e: Event): void => {
    if (!this.openPreviewChipId) return;
    const path = e.composedPath();
    // The popover now lives in a separate overlay host — a click inside it (scroll/select) is not "outside".
    const inside = (this.host && path.includes(this.host)) || (this.overlayHost && path.includes(this.overlayHost));
    if (!inside) {
      this.openPreviewChipId = null;
      this.removeOutsideClose();
      this.renderBar();
    }
  };

  // Document-level capture Escape: focus rarely lands in the chip host after a mouse click, so
  // a host-scoped listener never fires. Only swallow the key while a popover is actually open.
  private onEscKeydown = (e: KeyboardEvent): void => {
    if (!this.openPreviewChipId || e.key !== 'Escape') return;
    e.stopPropagation();
    this.openPreviewChipId = null;
    this.removeOutsideClose();
    this.renderBar();
  };

  private ensureOutsideClose(): void {
    document.addEventListener('click', this.outsideClose, true);
    document.addEventListener('keydown', this.onEscKeydown, true);
  }

  private removeOutsideClose(): void {
    document.removeEventListener('click', this.outsideClose, true);
    document.removeEventListener('keydown', this.onEscKeydown, true);
  }

  // --- submit interception (user-initiated) -----------------------------

  private onKeydown = (e: KeyboardEvent): void => {
    // AI Studio sends on Ctrl+Enter by default (button.ctrl-enter-submits) or plain Enter when
    // configured for Enter-to-submit. Only AI Studio may consume the Ctrl+Enter chord.
    const isAistudio = this.adapter?.name === 'AIStudioAdapter';
    if (!isChipSubmitEnter(e, { allowCtrl: isAistudio }) || !this.adapter) return;
    const anchors = this.adapter.getChipAnchors?.();
    if (!anchors) return;
    const target = e.target as Node | null;
    if (!target || !anchors.input.contains(target)) return;
    // In AI Studio's default Ctrl+Enter / Cmd+Enter mode, plain Enter inserts a newline; leave it native.
    if (isAistudio && !(e.ctrlKey || e.metaKey) && (anchors.ctrlEnterOnly || anchors.container.querySelector('ms-run-button button.ctrl-enter-submits, button.ctrl-enter-submits'))) {
      return;
    }
    // A merge/submit already owns this gesture: swallow a second Enter so the page cannot send
    // the draft a second time while the chip payload is being merged.
    if (this.flushing || this.sending) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if ((this.adapter.name === 'GeminiAdapter' || isAistudio) && typeof window !== 'undefined') {
      this.reconcileToolResultChips(window.location.href);
    }
    if (!this.chips.length) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void this.submitWithPendingChips(this.adapter);
  };

  private onClick = (e: MouseEvent): void => {
    if (!e.isTrusted || !this.adapter) return;

    // Gemini's real Send control can be replaced or sit next to other icon controls, and the
    // click target is often a nested SVG/span. Ask the adapter itself (composer-scoped send
    // recognition) instead of re-deriving it from a selector: this intercepts the composer's
    // Send only, never Stop/mic/attach or another composer's control.
    if (this.adapter.name === 'GeminiAdapter') {
      const path = e.composedPath?.() ?? [];
      const target = path.find(node => node instanceof Element && node.tagName === 'BUTTON');
      if (!target) return;
      if (!this.adapter.matchesNativeSendControl?.(target)) return;
      if (this.flushing || this.sending) {
        // Duplicate click while the pending payload is mid-merge: swallow it, never let the page
        // dispatch a second turn.
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      if (typeof window !== 'undefined') {
        this.reconcileToolResultChips(window.location.href);
      }
      if (!this.chips.length) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      void this.submitWithPendingChips(this.adapter);
      return;
    }

    const isAistudio = this.adapter.name === 'AIStudioAdapter';
    if (!isAistudio && (!this.chips.length || this.flushing || this.sending)) return;
    const anchors = this.adapter.getChipAnchors?.();
    if (!anchors || !anchors.submitButtonSelector) return;
    const target = e.target as Element | null;
    const control = target?.closest?.(anchors.submitButtonSelector) ?? null;
    // Only intercept the composer's own send control; leave unrelated page buttons to their
    // native behaviour. Gemini is handled above with adapter-scoped recognition.
    if (!control) return;
    // AI Studio: the run control must belong to the captured composer. A click in a competing
    // composer is left to the page and never flushes this composer's pending chips.
    if (isAistudio && !anchors.container.contains(control)) return;
    if (isAistudio && (this.flushing || this.sending)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (isAistudio && typeof window !== 'undefined') {
      this.reconcileToolResultChips(window.location.href);
    }
    if (!this.chips.length) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    void this.submitWithPendingChips(this.adapter);
  };

  /** Shared user-gesture path: flush pending chips through the adapter, then submit exactly once. */
  private async submitWithPendingChips(adapter: AdapterPlugin): Promise<void> {
    if (this.sending || this.flushing || !this.chips.length || !adapter.submitForm) return;
    const guardComposer = adapter.name === 'GeminiAdapter' || adapter.name === 'AIStudioAdapter';
    const input = guardComposer ? adapter.getChipAnchors?.()?.input : undefined;
    if (guardComposer && !input) return;

    const href = window.location.href;
    const sessionId = getCurrentConversationSessionId();
    const sameConversation = () =>
      this.adapter === adapter && isSameConversationContext(href, window.location.href, sessionId);
    const options = input ? {
      canProceed: () => sameConversation() && input.isConnected && adapter.getChipAnchors?.()?.input === input,
      submissionKind: 'user' as const,
    } : { submissionKind: 'user' as const };
    const pending = this.chips.slice();
    this.sending = true;
    // This trusted gesture is consumed before the page's turn gate sees it. Retire the old
    // cycle now, then let the adapter capture the complete draft at actual dispatch.
    if (adapter.name === 'AIStudioAdapter') cancelAistudioSubmission();
    try {
      const sent = await adapter.submitForm(options);
      if (!sent && sameConversation()) this.restoreChipsIfPayloadLost(pending);
    } catch (error) {
      logger.error('Chip submit failed', error);
      if (sameConversation()) this.restoreChipsIfPayloadLost(pending);
    } finally {
      this.sending = false;
      if (this.chips.length) this.renderBar();
      else this.removeListeners();
    }
  }

  private ensureListeners(): void {
    if (this.listenersAttached) return;
    // Gemini and AI Studio bind Enter/click on the composer themselves and can dispatch the
    // user's turn before a document-capture listener runs. Window capture is the earliest
    // extension hook, so the chip payload is merged before the page (or the AI Studio gate's
    // document listener) reads the draft. Other hosts keep the legacy document hook.
    const useWindowCapture = this.adapter?.name === 'GeminiAdapter' || this.adapter?.name === 'AIStudioAdapter';
    const host: Window | Document = useWindowCapture ? window : document;
    host.addEventListener('keydown', this.onKeydown as EventListener, true);
    host.addEventListener('click', this.onClick as EventListener, true);
    this.listenerHost = host;
    this.listenersAttached = true;
  }

  private removeListeners(): void {
    if (!this.listenersAttached || !this.listenerHost) return;
    this.listenerHost.removeEventListener('keydown', this.onKeydown as EventListener, true);
    this.listenerHost.removeEventListener('click', this.onClick as EventListener, true);
    this.listenerHost = null;
    this.listenersAttached = false;
  }

  // --- watchdog: re-anchor the bar across editor re-renders / SPA nav ----

  private ensureWatchdog(): void {
    if (this.watchdog != null) return;
    this.watchdog = window.setInterval(() => {
      if (!this.chips.length) return;
      if ((this.adapter?.name === 'GeminiAdapter' || this.adapter?.name === 'AIStudioAdapter') && typeof window !== 'undefined') {
        this.reconcileToolResultChips(window.location.href);
        if (!this.chips.length) return;
      }
      const anchors = this.adapter?.getChipAnchors?.();
      if (!anchors) {
        // Input not on page right now — drop the UI but keep chips for its return.
        this.removeUI();
        return;
      }
      if (!this.host?.isConnected || this.host.parentElement !== anchors.container) {
        this.ensureUI(anchors);
        this.ensureListeners();
      }
    }, 800);
  }

  private stopWatchdog(): void {
    if (this.watchdog != null) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
  }
}

export const inputChips = new InputChipManager();
