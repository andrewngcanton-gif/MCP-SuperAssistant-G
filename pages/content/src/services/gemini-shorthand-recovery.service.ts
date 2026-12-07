// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Sends the current Gemini Insert instructions through the existing adapter path when a task
 * follow-up loses the MCP call format. No short pre-reminder and no replayed commands: the model
 * receives the same full instruction text the user would Insert, plus one short recovery note,
 * and decides from the original task and the real schemas what to retry.
 */

import { createLogger } from '@extension/shared/lib/logger';
import { isRecoverableToolErrorMeta, t, type McpToolErrorMeta } from '@extension/shared';
import type { ComposerSnapshot } from '../plugins/plugin-types';
import {
  getGeminiToolResultSent,
  isGeminiHost,
  isGeminiResponseHistorical,
} from '../render_prescript/src/provenance/geminiTurnGate';
import { isSameConversationContext, isSameConversationHref } from '../render_prescript/src/provenance/conversationRoute';
import { instructionsState } from '../components/sidebar/Instructions/instructionsState';
import { generateInstructionsForPreferences } from '../components/sidebar/Instructions/instructionPipeline';
import { useUIStore } from '../stores/ui.store';
import { useToolStore } from '../stores/tool.store';
import { inputChips } from './input-chips';
import {
  clearGeminiRecoveryRequestHandler,
  setGeminiRecoveryRequestHandler,
  type GeminiRecoveryGuard,
  type GeminiRecoveryRequest,
} from '../render_prescript/src/recovery/geminiRecoveryBridge';

const logger = createLogger('GeminiShorthandRecoveryService');

export const GEMINI_RECOVERY_INSTRUCTIONS_KEY = 'gemini-recovery-instructions';
export const GEMINI_RECOVERY_NOTE_TEXT =
  'Continue the original task using only the real tools and schemas above. Retry only the step that failed or has not run; do not repeat successful calls or invent parameters or results.';

export const buildGeminiRecoveryPrompt = (instructions: string): string =>
  `${instructions.trim()}\n\n${GEMINI_RECOVERY_NOTE_TEXT}`;

/**
 * The exact text the sidebar Insert action uses. `instructionsState` is the live Insert payload;
 * when it is not mounted/ready (tests, early page load), regenerate through the same production
 * pipeline and current preferences (prompt mode, custom instructions, RTK, enabled tools).
 */
export const resolveGeminiRecoveryInstructions = (): string | null => {
  const live = instructionsState.instructions?.trim();
  if (live) return live;

  const { preferences } = useUIStore.getState();
  const { availableTools, enabledTools } = useToolStore.getState();
  const tools = availableTools
    .filter(tool => enabledTools.has(tool.name))
    .map(tool => ({
      name: tool.name,
      schema:
        typeof tool.schema === 'string' ? tool.schema : JSON.stringify(tool.input_schema ?? {}),
      description: tool.description || '',
    }));
  if (tools.length === 0) return null;

  const generated = generateInstructionsForPreferences(
    {
      promptMode: preferences.promptMode,
      customInstructions: preferences.customInstructions,
      customInstructionsEnabled: preferences.customInstructionsEnabled,
      useRtkWithWebCodex: preferences.useRtkWithWebCodex,
    },
    tools,
  ).trim();
  return generated || null;
};

export const isGeminiRecoveryErrorMeta = (meta?: McpToolErrorMeta | null): boolean =>
  isRecoverableToolErrorMeta(meta);

type RecoveryMode = 'shorthand' | 'error-manual';

type RetryDetail = GeminiRecoveryRequest;

let initialized = false;
let inFlight = false;

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();

const currentHref = (): string => (typeof window !== 'undefined' ? window.location.href : '');

const automationFullyOn = (): boolean => {
  const state = (window as any).__mcpAutomationState;
  return state?.autoExecute === true && state?.autoInsert === true && state?.autoSubmit === true;
};

const claimTrustedSend = (): boolean => {
  const sent = getGeminiToolResultSent();
  if (!sent) return false;
  if (!isSameConversationContext(sent.href, currentHref(), sent.sessionId)) return false;
  return document.querySelectorAll('user-query').length <= sent.userQueryCountAtSend + 1;
};

const isResponseStillCurrent = (response: Element | null | undefined): boolean => {
  if (!response || !response.isConnected) return false;
  const responses = document.querySelectorAll('model-response');
  if (responses.length === 0 || responses[responses.length - 1] !== response) return false;
  return !isGeminiResponseHistorical(response as HTMLElement);
};

/**
 * A manual error entry stays valid for the latest failure turn. The one following user bubble
 * may be the just-sent error result (matched by native error text); a new task, a later model
 * response, or two added user bubbles invalidate it.
 */
const isManualRecoveryStillCurrent = (guard?: GeminiRecoveryGuard): boolean => {
  if (!guard || !guard.response.isConnected) return false;
  const responses = document.querySelectorAll('model-response');
  if (responses.length === 0 || responses[responses.length - 1] !== guard.response) return false;

  const queries = Array.from(document.querySelectorAll('user-query'));
  if (queries.length < guard.baselineUserQueries) return false;
  const added = queries.slice(guard.baselineUserQueries);
  if (added.length > 1) return false;
  if (added.length === 1) {
    const marker = normalize(guard.errorMarker);
    if (!marker) return false;
    if (!normalize(added[0].textContent || '').includes(marker)) return false;
  }
  return true;
};

const clearOwnPrompt = async (
  plugin: { captureComposerSnapshot?: () => ComposerSnapshot | null },
  snapshot: ComposerSnapshot,
  prompt: string,
): Promise<void> => {
  if (!snapshot.input.isConnected) return;
  if (!isSameConversationContext(snapshot.href, currentHref())) return;
  const current = plugin.captureComposerSnapshot?.();
  if (!current || current.input !== snapshot.input) return;
  const draft = normalize(current.draft);
  const promptNormalized = normalize(prompt);
  if (!draft.includes(promptNormalized)) return;
  const remainder = draft
    .replace(promptNormalized, '')
    .replace(/(?:^|\s)---(?:\s|$)/g, ' ')
    .trim();
  if (remainder.length > 0) return; // the user added text after our write
  const input = snapshot.input;
  if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
    (input as HTMLTextAreaElement).value = '';
  } else if (input.classList.contains('ql-editor')) {
    input.innerHTML = '<p><br></p>';
  } else {
    input.textContent = '';
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
};

const notifyResult = (detail: RetryDetail, ok: boolean, reason?: string): void => {
  document.dispatchEvent(
    new CustomEvent('mcp:gemini-shorthand-retry-result', {
      detail: { element: detail.element, hint: detail.hint, ok, reason },
    }),
  );
};

async function handleRetry(detail: RetryDetail): Promise<void> {
  if (!detail.element || !isGeminiHost()) return;
  if (detail.href && !isSameConversationContext(detail.href, currentHref(), detail.sessionId)) {
    notifyResult(detail, false, 'conversation-changed');
    return;
  }
  if (inFlight) return;
  const mode: RecoveryMode = detail.mode ?? 'shorthand';
  if (!detail.manual && !automationFullyOn()) {
    notifyResult(detail, false, 'automation-off');
    return;
  }
  if (!detail.manual && mode === 'shorthand' && !claimTrustedSend()) {
    notifyResult(detail, false, 'not-eligible');
    return;
  }
  if (mode === 'shorthand') {
    if (!isResponseStillCurrent(detail.response)) {
      notifyResult(detail, false, 'stale-response');
      return;
    }
  } else if (!isManualRecoveryStillCurrent(detail.guard)) {
    notifyResult(detail, false, 'stale-response');
    return;
  }

  const pendingSources = inputChips.pendingChipSources();
  if (mode === 'error-manual') {
    if (pendingSources.some(source => source !== 'tool-result')) {
      notifyResult(detail, false, 'chips-pending');
      return;
    }
  } else if (pendingSources.length > 0) {
    notifyResult(detail, false, 'chips-pending');
    return;
  }

  const instructions = resolveGeminiRecoveryInstructions();
  if (!instructions) {
    notifyResult(detail, false, 'instructions-unavailable');
    return;
  }
  const prompt = buildGeminiRecoveryPrompt(instructions);

  inFlight = true;
  let snapshot: ComposerSnapshot | null = null;
  let wrotePrompt = false;
  let pluginRef: any = null;
  try {
    const { useAdapterStore } = await import('../stores/adapter.store');
    const plugin = useAdapterStore.getState().getActiveAdapter()?.plugin ?? null;
    pluginRef = plugin;
    if (!plugin || plugin.name !== 'GeminiAdapter' || !plugin.insertText || !plugin.submitForm) {
      notifyResult(detail, false, 'adapter-unavailable');
      return;
    }
    if (typeof plugin.isGenerating === 'function' && plugin.isGenerating()) {
      notifyResult(detail, false, 'generating');
      return;
    }
    if (!detail.manual && !automationFullyOn()) {
      notifyResult(detail, false, 'automation-off');
      return;
    }

    snapshot = plugin.captureComposerSnapshot?.() ?? null;
    if (!snapshot || normalize(snapshot.draft).length > 0) {
      notifyResult(detail, false, 'composer-busy');
      return;
    }
    const hrefAtStart = currentHref();

    // The chip bar carries the payload until the normal send flushes it. Reusing an existing
    // recovery chip (auto insert then manual fallback) avoids a duplicate instruction copy.
    if (!inputChips.hasChipKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY)) {
      const inserted = await plugin.insertText(prompt, {
        source: 'instructions',
        label: t('chips.mcpInstructions'),
        chipKey: GEMINI_RECOVERY_INSTRUCTIONS_KEY,
      });
      if (!inserted) {
        inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
        notifyResult(detail, false, 'insert-failed');
        return;
      }
      wrotePrompt = true;
    }

    if (!isSameConversationHref(hrefAtStart, currentHref())) {
      if (wrotePrompt) inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
      notifyResult(detail, false, 'composer-changed');
      return;
    }
    if (!detail.manual && !automationFullyOn()) {
      if (wrotePrompt) inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
      notifyResult(detail, false, 'automation-off');
      return;
    }

    const stillCurrent = () =>
      mode === 'shorthand'
        ? isResponseStillCurrent(detail.response)
        : isManualRecoveryStillCurrent(detail.guard);
    const automatic = !detail.manual;
    const sent = await plugin.submitForm({
      composerSnapshot: snapshot,
      submissionKind: 'recovery',
      canProceed: () =>
        isSameConversationHref(hrefAtStart, currentHref()) &&
        snapshot!.input.isConnected &&
        (!automatic || automationFullyOn()) &&
        stillCurrent(),
    });

    if (sent) {
      notifyResult(detail, true);
      return;
    }
    inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
    if (mode === 'shorthand') {
      await clearOwnPrompt(plugin, snapshot, prompt);
    }
    notifyResult(detail, false, 'submit-failed');
  } catch (error) {
    logger.warn('Gemini full-instructions recovery failed', error);
    inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
    if (mode === 'shorthand' && snapshot && pluginRef) {
      await clearOwnPrompt(pluginRef, snapshot, prompt);
    }
    notifyResult(detail, false, 'error');
  } finally {
    inFlight = false;
  }
}

export function initializeGeminiShorthandRecovery(): void {
  if (initialized || typeof document === 'undefined' || !isGeminiHost()) return;
  initialized = true;
  setGeminiRecoveryRequestHandler(detail => {
    void handleRetry(detail);
  });
}

export function cleanupGeminiShorthandRecovery(): void {
  clearGeminiRecoveryRequestHandler();
  initialized = false;
  inFlight = false;
}
