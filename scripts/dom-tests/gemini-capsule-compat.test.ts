// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Dual-DOM compatibility test suite for Gemini legacy (Angular + Quill) vs.
 * new floating capsule UI (React + Base UI + StyleX + Lexical) reported in Issue #11.
 *
 * NOTE on fixtures:
 * The reporter captured the rendered tool card (`.function-block.exec-success`) inside
 * `div[data-testid="code-block"]`, so raw `<pre>` model output blocks in the capsule
 * fixture below are reconstructed fixtures matching that outer DOM container structure.
 * Red tests on the unmodified v0.2.9 baseline prove the fixture behavior against baseline
 * code; live rollout Lexical paste behavior and live auto-execute pause still require
 * verification on a real rolled-out account.
 */

import { GeminiAdapter } from '@src/plugins/adapters/gemini.adapter';
import { inputChips } from '@src/services/input-chips';
import { automationService } from '@src/services/automation.service';
import {
  abruptlyEndedStreams,
  completedStreams,
  streamingObservers,
  streamingLastUpdated,
} from '@src/render_prescript/src/observer/streamObserver';
import { stopStalledStreamDetection } from '@src/render_prescript/src/observer/stalledStreamHandler';
import {
  startDirectMonitoring,
  stopDirectMonitoring,
} from '@src/render_prescript/src/observer/mutationObserver';
import {
  processFunctionResults,
  startFunctionResultMonitoring,
  stopFunctionResultMonitoring,
} from '@src/render_prescript/src/observer/functionResultObserver';
import { CONFIG, getConfig } from '@src/render_prescript/src/core/config';
import { useUIStore } from '@src/stores/ui.store';
import { useToolStore } from '@src/stores/tool.store';
import { useConnectionStore } from '@src/stores/connection.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { instructionsState } from '@src/components/sidebar/Instructions/instructionsState';
import {
  renderedFunctionBlocks,
  performanceCleanup,
} from '@src/render_prescript/src/renderer/functionBlock';
import {
  processedResultElements,
  renderedFunctionResults,
} from '@src/render_prescript/src/renderer/functionResult';
import {
  hasVisibleGeminiStopControl,
  initializeGeminiTurnGate,
  isGeminiResponseHistorical,
  markGeminiToolResultSent,
  resetGeminiTurnGateForTests,
} from '@src/render_prescript/src/provenance/geminiTurnGate';
import { isGeminiCapsuleComposer, readEditableText } from '@src/render_prescript/src/provenance/geminiControls';
import {
  clearGeminiEditorText,
  computeCapsuleChipFlushReconcileTimeoutMs,
  writeGeminiEditorText,
} from '@src/render_prescript/src/provenance/geminiEditor';
import {
  SHORTHAND_HINT_ATTR,
  isGeminiShorthandOnlyResponse,
  resetGeminiShorthandRecoveryForTests,
  scanGeminiShorthandRecovery,
} from '@src/render_prescript/src/recovery/geminiShorthandRecovery';
import {
  cleanupGeminiShorthandRecovery,
  initializeGeminiShorthandRecovery,
} from '@src/services/gemini-shorthand-recovery.service';
import { resetGeminiRecoveryBudgetForTests } from '@src/render_prescript/src/recovery/geminiRecoveryBudget';

declare global {
  interface Window {
    __setMockHost: (h: string) => void;
    __setMockPath: (p: string) => void;
    __testResults?: Array<{ name: string; pass: boolean; error?: string }>;
    __testsDone?: boolean;
  }
}

type UiVariant = 'legacy' | 'capsule';

interface MountedGeminiPage {
  variant: UiVariant;
  root: HTMLElement;
  transcriptHost: HTMLElement;
  editor: HTMLElement;
  getComposerFormOrArea: () => HTMLElement;
  getSendButton: () => HTMLButtonElement | null;
  getStopButton: () => HTMLButtonElement | null;
  getExpectedButtonContainer: () => HTMLElement;
  sentMessages: string[];
  setDraft: (text: string) => void;
  setStop: (generating: boolean) => void;
  triggerUserSendViaButton: (text: string) => void;
  triggerUserSendViaEnter: (text: string) => void;
  replaceComposerShellKeepingEditor: () => HTMLElement;
  replaceComposerAndEditor: () => HTMLElement;
  appendUserBubble: (
    text: string,
    options?: { id?: string; withPreCode?: string; emptyShell?: boolean; paragraphs?: string[] },
  ) => {
    turnWrapper: HTMLElement;
    userQuery: HTMLElement;
    bubble: HTMLElement;
    contentHost: HTMLElement;
  };
  appendModelResponseWithJsonl: (options: {
    turnId: string;
    toolName: string;
    callId: number;
    params: Record<string, string>;
    settled?: boolean;
    latest?: boolean;
    blockId?: string;
  }) => {
    turnWrapper: HTMLElement;
    modelResponse: HTMLElement;
    pre: HTMLPreElement;
  };
  appendStreamingModelResponseWithJsonl: (options: {
    turnId: string;
    toolName: string;
    callId: number;
    params: Record<string, string>;
    latest?: boolean;
    blockId?: string;
    startEmptyPre?: boolean;
    startWithProseOnly?: string;
  }) => {
    turnWrapper: HTMLElement;
    modelResponse: HTMLElement;
    pre: HTMLPreElement | null;
    startStreaming: () => HTMLPreElement;
    finish: () => void;
    insertStaticCompleteDirectly: () => HTMLPreElement;
  };
  appendShorthandModelResponse: (options: {
    turnId: string;
    toolName: string;
    args: Record<string, unknown>;
    settled?: boolean;
    latest?: boolean;
  }) => {
    turnWrapper: HTMLElement;
    modelResponse: HTMLElement;
    codeBlock: HTMLElement;
    pre: HTMLPreElement;
  };
}

const results: Array<{ name: string; pass: boolean; error?: string }> = [];

const assert = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const waitFor = async (cond: () => boolean, ms: number, message: string): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(message);
    await sleep(30);
  }
};

const clickTrusted = (element: HTMLElement): void => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  (event as any).__simTrusted = true;
  element.dispatchEvent(event);
};

const keydownEnterTrusted = (element: HTMLElement): void => {
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  (event as any).__simTrusted = true;
  element.dispatchEvent(event);
};

const buildJsonlCallText = (
  toolName: string,
  callId: number,
  params: Record<string, string>,
): string =>
  [
    JSON.stringify({ type: 'function_call_start', name: toolName, call_id: callId }),
    ...Object.entries(params).map(([key, value]) => JSON.stringify({ type: 'parameter', key, value })),
    JSON.stringify({ type: 'function_call_end', call_id: callId }),
  ].join('\n');

const buildIncompleteJsonlCallText = (
  toolName: string,
  callId: number,
  params: Record<string, string>,
): string =>
  [
    JSON.stringify({ type: 'function_call_start', name: toolName, call_id: callId }),
    ...Object.entries(params).map(([key, value]) => JSON.stringify({ type: 'parameter', key, value })),
  ].join('\n');

const isElementVisiblyRendered = (el: HTMLElement | null): boolean => {
  if (!el || !el.isConnected) return false;
  for (let cur: HTMLElement | null = el; cur && cur !== document.body; cur = cur.parentElement) {
    if (cur.hasAttribute('hidden')) return false;
    const style = getComputedStyle(cur);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
      return false;
    }
  }
  return true;
};

const summarizeRun = (calls: string[], sentMessages: string[]): string =>
  `calls=${calls.length} (${JSON.stringify(calls)}), sent=${sentMessages.length} (${JSON.stringify(
    sentMessages.map(m => (m.length > 160 ? `${m.slice(0, 160)}...` : m)),
  )})`;

// ---------------------------------------------------------------------------
// Dual-DOM fixture builders (legacy Angular/Quill vs. new Capsule React/Lexical)
// ---------------------------------------------------------------------------

function mountLegacyPage(): MountedGeminiPage {
  document.body.innerHTML = '';
  const main = document.createElement('main');
  const transcriptHost = document.createElement('div');
  transcriptHost.className = 'conversation-container';

  let container = document.createElement('div');
  container.className = 'input-area-container';
  let inputArea = document.createElement('div');
  inputArea.className = 'input-area';
  let leadingActions = document.createElement('div');
  leadingActions.className = 'leading-actions-wrapper';
  Object.assign(leadingActions.style, { display: 'flex', flexDirection: 'row', alignItems: 'center' });
  const plusBtn = document.createElement('button');
  plusBtn.type = 'button';
  plusBtn.setAttribute('aria-label', 'Add files');
  Object.assign(plusBtn.style, { width: '36px', height: '36px', display: 'inline-flex' });
  leadingActions.appendChild(plusBtn);

  let editor = document.createElement('div');
  editor.className = 'ql-editor textarea new-input-ui';
  editor.setAttribute('contenteditable', 'true');
  editor.innerHTML = '<p><br></p>';
  Object.assign(editor.style, { width: '320px', height: '40px', display: 'block' });

  let actionBtn = document.createElement('button');
  actionBtn.type = 'button';
  Object.assign(actionBtn.style, { width: '36px', height: '36px', display: 'inline-flex' });

  const sentMessages: string[] = [];
  let stopMode = false;

  const syncBtn = () => {
    if (stopMode) {
      actionBtn.className = 'stop-button';
      actionBtn.setAttribute('aria-label', 'Stop generating');
      actionBtn.removeAttribute('disabled');
      actionBtn.removeAttribute('aria-disabled');
    } else {
      actionBtn.className = 'send-button';
      actionBtn.setAttribute('aria-label', 'Send message');
      if (readEditableText(editor).trim()) {
        actionBtn.disabled = false;
        actionBtn.removeAttribute('aria-disabled');
      } else {
        actionBtn.disabled = true;
        actionBtn.setAttribute('aria-disabled', 'true');
      }
    }
  };

  const wireEditorAndButton = () => {
    editor.addEventListener('input', syncBtn);
    actionBtn.addEventListener('click', () => {
      if (stopMode || actionBtn.disabled) return;
      const text = readEditableText(editor);
      if (!text.trim()) return;
      sentMessages.push(text);
      editor.innerHTML = '<p><br></p>';
      syncBtn();
    });
  };
  wireEditorAndButton();
  syncBtn();

  inputArea.append(leadingActions, editor, actionBtn);
  container.appendChild(inputArea);
  main.append(transcriptHost, container);
  document.body.appendChild(main);

  const setDraft = (text: string) => {
    editor.innerHTML = '';
    const p = document.createElement('p');
    p.textContent = text;
    editor.appendChild(p);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  };

  return {
    variant: 'legacy',
    root: main,
    transcriptHost,
    get editor() {
      return editor;
    },
    getComposerFormOrArea: () => container,
    getSendButton: () => (!stopMode ? actionBtn : null),
    getStopButton: () => (stopMode ? actionBtn : null),
    getExpectedButtonContainer: () => leadingActions,
    sentMessages,
    setDraft,
    setStop: (generating: boolean) => {
      stopMode = generating;
      syncBtn();
    },
    triggerUserSendViaButton: (text: string) => {
      setDraft(text);
      clickTrusted(actionBtn);
    },
    triggerUserSendViaEnter: (text: string) => {
      setDraft(text);
      keydownEnterTrusted(editor);
      sentMessages.push(text);
      editor.innerHTML = '<p><br></p>';
      syncBtn();
    },
    replaceComposerShellKeepingEditor: () => {
      const nextContainer = document.createElement('div');
      nextContainer.className = 'input-area-container';
      const nextInputArea = document.createElement('div');
      nextInputArea.className = 'input-area';
      nextInputArea.append(leadingActions, editor, actionBtn);
      nextContainer.appendChild(nextInputArea);
      container.replaceWith(nextContainer);
      container = nextContainer;
      inputArea = nextInputArea;
      return nextContainer;
    },
    replaceComposerAndEditor: () => {
      const nextContainer = document.createElement('div');
      nextContainer.className = 'input-area-container';
      const nextInputArea = document.createElement('div');
      nextInputArea.className = 'input-area';
      const nextEditor = document.createElement('div');
      nextEditor.className = 'ql-editor textarea new-input-ui';
      nextEditor.setAttribute('contenteditable', 'true');
      nextEditor.innerHTML = '<p><br></p>';
      Object.assign(nextEditor.style, { width: '320px', height: '40px', display: 'block' });
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      Object.assign(nextBtn.style, { width: '36px', height: '36px', display: 'inline-flex' });
      editor = nextEditor;
      actionBtn = nextBtn;
      wireEditorAndButton();
      syncBtn();
      nextInputArea.append(leadingActions, editor, actionBtn);
      nextContainer.appendChild(nextInputArea);
      container.replaceWith(nextContainer);
      container = nextContainer;
      inputArea = nextInputArea;
      return nextEditor;
    },
    appendUserBubble: (text, options) => {
      const turnWrapper = document.createElement('div');
      if (options?.id) turnWrapper.id = options.id;
      const uq = document.createElement('user-query');
      const qc = document.createElement('div');
      qc.className = 'query-content';
      if (!options?.emptyShell) {
        if (options?.paragraphs && options.paragraphs.length > 0) {
          for (const para of options.paragraphs) {
            const p = document.createElement('p');
            p.textContent = para;
            qc.appendChild(p);
          }
        } else if (options?.withPreCode) {
          const p = document.createElement('p');
          p.textContent = text;
          const pre = document.createElement('pre');
          pre.textContent = options.withPreCode;
          qc.append(p, pre);
        } else {
          const p = document.createElement('p');
          p.textContent = text;
          qc.appendChild(p);
        }
      }
      uq.appendChild(qc);
      turnWrapper.appendChild(uq);
      transcriptHost.appendChild(turnWrapper);
      return { turnWrapper, userQuery: uq, bubble: uq, contentHost: qc };
    },
    appendModelResponseWithJsonl: ({ turnId, toolName, callId, params, blockId }) => {
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      const mr = document.createElement('model-response');
      mr.id = `mr-${turnId}`;
      const pre = document.createElement('pre');
      if (blockId) pre.setAttribute('data-block-id', blockId);
      pre.textContent = buildJsonlCallText(toolName, callId, params);
      mr.appendChild(pre);
      turnWrapper.appendChild(mr);
      transcriptHost.appendChild(turnWrapper);
      return { turnWrapper, modelResponse: mr, pre };
    },
    appendStreamingModelResponseWithJsonl: ({
      turnId,
      toolName,
      callId,
      params,
      blockId,
      startEmptyPre = false,
      startWithProseOnly,
    }) => {
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      const mr = document.createElement('model-response');
      mr.id = `mr-${turnId}`;
      let pre: HTMLPreElement | null = null;
      if (startWithProseOnly !== undefined) {
        const p = document.createElement('p');
        p.textContent = startWithProseOnly;
        mr.appendChild(p);
      } else {
        pre = document.createElement('pre');
        if (blockId) pre.setAttribute('data-block-id', blockId);
        pre.textContent = startEmptyPre ? '' : buildIncompleteJsonlCallText(toolName, callId, params);
        mr.appendChild(pre);
      }
      turnWrapper.appendChild(mr);
      transcriptHost.appendChild(turnWrapper);

      const ensurePre = (): HTMLPreElement => {
        if (!pre) {
          pre = document.createElement('pre');
          if (blockId) pre.setAttribute('data-block-id', blockId);
          mr.appendChild(pre);
        }
        return pre;
      };
      return {
        turnWrapper,
        modelResponse: mr,
        get pre() {
          return pre;
        },
        startStreaming: () => {
          const target = ensurePre();
          target.textContent = buildIncompleteJsonlCallText(toolName, callId, params);
          return target;
        },
        finish: () => {
          const target = ensurePre();
          target.textContent = buildJsonlCallText(toolName, callId, params);
        },
        insertStaticCompleteDirectly: () => {
          const target = ensurePre();
          target.textContent = buildJsonlCallText(toolName, callId, params);
          return target;
        },
      };
    },
    appendShorthandModelResponse: ({ turnId, toolName, args }) => {
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      const mr = document.createElement('model-response');
      mr.id = `mr-${turnId}`;
      const codeBlock = document.createElement('code-block');
      const header = document.createElement('div');
      header.className = 'code-block-decoration';
      header.textContent = 'json';
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify({ tool: toolName, args }, null, 2);
      codeBlock.append(header, pre);
      mr.appendChild(codeBlock);
      turnWrapper.appendChild(mr);
      transcriptHost.appendChild(turnWrapper);
      return { turnWrapper, modelResponse: mr, codeBlock, pre };
    },
  };
}

/**
 * Capsule UI fixture based directly on reporter HTML from Issue #11 comments:
 * - Composer `<form>` -> 3-column CSS Grid (`--x-gridTemplateColumns: auto minmax(0, 1fr) auto;`)
 * - Col 1 (`1 / 2`): `+` button `button[aria-haspopup="menu"]` with `<span aria-hidden="true">plus</span>`
 * - Col 2 (`2 / 3`): `div[role="textbox"][data-test-id="prompt-input"][data-lexical-editor="true"][contenteditable="true"]`
 * - Col 3 (`3 / 4`): mic button + dynamic `button[data-test-id="send-button"]` or `button[data-test-id="stop-button"]`
 * - Messages inside `<article aria-label="对话">`:
 *   - User: `section[data-test-id="user-query"]` -> `div[data-testid="user-prompt-bubble"]` -> `div[data-testid="user-prompt-content"]`
 *   - Model: `section[data-test-id="model-response"]` -> `div[data-model-response-turn-id]` -> `div[data-testid="code-block"]` -> `<pre>` (reconstructed fixture)
 */
function mountCapsulePage(options?: {
  strictLexicalPasteOnly?: boolean;
  pasteDelayMs?: number | ((dispatchIndex: number) => number);
  dropPasteAttempt?: (dispatchIndex: number) => boolean;
  preventDefaultOnPaste?: boolean;
  handleBeforeInputDelete?: boolean;
  onPasteDispatched?: () => void;
  transformPastedText?: (pasted: string, dispatchIndex: number) => string;
  autoLinkUrls?: boolean;
}): MountedGeminiPage {
  document.body.innerHTML = '';
  const strictPaste = options?.strictLexicalPasteOnly === true;
  const pasteDelayOption = options?.pasteDelayMs ?? 15;
  const dropPasteAttempt = options?.dropPasteAttempt;
  const preventDefaultOnPaste = options?.preventDefaultOnPaste ?? true;
  const handleBeforeInputDelete = options?.handleBeforeInputDelete ?? true;
  const onPasteDispatched = options?.onPasteDispatched;
  const transformPastedText = options?.transformPastedText;
  const autoLinkUrls = options?.autoLinkUrls === true;
  let pasteDispatchCount = 0;

  const scroller = document.createElement('div');
  scroller.setAttribute('role', 'presentation');
  scroller.setAttribute('data-has-overflow-y', '');
  scroller.setAttribute('data-overflow-y-start', '');

  const article = document.createElement('article');
  article.setAttribute('aria-label', '对话');
  const transcriptHost = document.createElement('div');
  article.appendChild(transcriptHost);
  scroller.appendChild(article);

  const sentMessages: string[] = [];
  let stopMode = false;
  // In strictPaste mode, mimics per-editor Lexical internal state that ONLY updates via paste/user input,
  // ignoring direct DOM mutations (`textContent = ...` + plain `Event('input')`).
  const editorModels = new WeakMap<HTMLElement, string>();
  const getEditorModel = (ed: HTMLElement): string => editorModels.get(ed) ?? '';
  const setEditorModel = (ed: HTMLElement, text: string): void => {
    editorModels.set(ed, text);
  };

  const createSendButton = (): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'submit';
    btn.setAttribute('aria-label', '发送消息');
    btn.setAttribute('data-test-id', 'send-button');
    btn.setAttribute('data-base-ui-tooltip-trigger', '');
    Object.assign(btn.style, { width: '32px', height: '32px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' });
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = 'arrow_upward';
    btn.appendChild(icon);
    return btn;
  };

  const createStopButton = (): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-label', '停止回答');
    btn.setAttribute('data-test-id', 'stop-button');
    btn.setAttribute('data-base-ui-tooltip-trigger', '');
    Object.assign(btn.style, { width: '32px', height: '32px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' });
    const icon = document.createElement('span');
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = 'stop';
    btn.appendChild(icon);
    return btn;
  };

  const createEditorElement = (): HTMLElement => {
    const ed = document.createElement('div');
    ed.setAttribute('aria-label', '问问 Gemini');
    ed.setAttribute('aria-multiline', 'true');
    ed.setAttribute('aria-placeholder', '问问 Gemini');
    ed.setAttribute('contenteditable', 'true');
    ed.setAttribute('data-test-id', 'prompt-input');
    ed.setAttribute('role', 'textbox');
    ed.setAttribute('tabindex', '0');
    ed.setAttribute('data-lexical-editor', 'true');
    ed.setAttribute('dir', 'ltr');
    Object.assign(ed.style, {
      minHeight: '24px',
      maxHeight: '168px',
      width: '320px',
      display: 'block',
      whiteSpace: 'pre-wrap',
      wordBreak: 'break-word',
    });
    const p = document.createElement('p');
    p.setAttribute('dir', 'ltr');
    p.appendChild(document.createElement('br'));
    ed.appendChild(p);
    return ed;
  };

  const renderLexicalDomFromModel = (ed: HTMLElement, text: string) => {
    ed.textContent = '';
    const lines = text.length > 0 ? text.split('\n') : [''];
    for (const line of lines) {
      const p = document.createElement('p');
      p.setAttribute('dir', 'ltr');
      if (line.length > 0) {
        if (autoLinkUrls && /https?:\/\/[^\s)]+/.test(line)) {
          const urlRegex = /(https?:\/\/[^\s)]+)/g;
          let lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = urlRegex.exec(line)) !== null) {
            if (match.index > lastIndex) {
              const beforeSpan = document.createElement('span');
              beforeSpan.setAttribute('data-lexical-text', 'true');
              beforeSpan.textContent = line.slice(lastIndex, match.index);
              p.appendChild(beforeSpan);
            }
            const a = document.createElement('a');
            a.setAttribute('href', match[1]);
            const urlSpan = document.createElement('span');
            urlSpan.setAttribute('data-lexical-text', 'true');
            urlSpan.textContent = match[1];
            a.appendChild(urlSpan);
            p.appendChild(a);
            lastIndex = match.index + match[1].length;
          }
          if (lastIndex < line.length) {
            const afterSpan = document.createElement('span');
            afterSpan.setAttribute('data-lexical-text', 'true');
            afterSpan.textContent = line.slice(lastIndex);
            p.appendChild(afterSpan);
          }
        } else {
          const span = document.createElement('span');
          span.setAttribute('data-lexical-text', 'true');
          span.textContent = line;
          p.appendChild(span);
        }
      } else {
        p.appendChild(document.createElement('br'));
      }
      ed.appendChild(p);
    }
  };

  let form: HTMLFormElement;
  let col1: HTMLElement;
  let col2Inner: HTMLElement;
  let col3: HTMLElement;
  let editor: HTMLElement;
  let sendBtn: HTMLButtonElement | null = null;
  let stopBtn: HTMLButtonElement | null = null;

  const currentEffectiveText = (): string =>
    strictPaste ? getEditorModel(editor) : readEditableText(editor);

  const syncRightSlot = () => {
    if (sendBtn && sendBtn.parentNode) sendBtn.remove();
    if (stopBtn && stopBtn.parentNode) stopBtn.remove();
    sendBtn = null;
    stopBtn = null;

    if (stopMode) {
      stopBtn = createStopButton();
      col3.appendChild(stopBtn);
      return;
    }

    if (currentEffectiveText().trim().length > 0) {
      sendBtn = createSendButton();
      sendBtn.addEventListener('click', e => {
        e.preventDefault();
        if (stopMode) return;
        const text = currentEffectiveText();
        if (!text.trim()) return;
        sentMessages.push(text);
        setEditorModel(editor, '');
        renderLexicalDomFromModel(editor, '');
        syncRightSlot();
      });
      col3.appendChild(sendBtn);
    }
  };

  const wireEditor = (ed: HTMLElement) => {
    ed.addEventListener('paste', (e: ClipboardEvent) => {
      pasteDispatchCount++;
      const attempt = pasteDispatchCount;
      onPasteDispatched?.();
      const pasted = e.clipboardData?.getData('text/plain') ?? '';
      if (!pasted) return;
      if (dropPasteAttempt?.(attempt)) {
        return;
      }
      if (preventDefaultOnPaste) {
        e.preventDefault();
      }
      const delay = typeof pasteDelayOption === 'function' ? pasteDelayOption(attempt) : pasteDelayOption;
      // Simulate Lexical async reconciliation on paste without clobbering mid-flight user edits
      setTimeout(() => {
        if (!ed.isConnected) return;
        const current = strictPaste ? getEditorModel(ed) : readEditableText(ed);
        const applied = transformPastedText ? transformPastedText(pasted, attempt) : pasted;
        const next = current ? `${current}${applied}` : applied;
        setEditorModel(ed, next);
        renderLexicalDomFromModel(ed, next);
        if (ed === editor) syncRightSlot();
      }, delay);
    });

    ed.addEventListener('beforeinput', (e: Event) => {
      const ie = e as InputEvent;
      if (ie.inputType === 'deleteContentBackward') {
        if (handleBeforeInputDelete) {
          ie.preventDefault();
          setTimeout(() => {
            if (!ed.isConnected) return;
            setEditorModel(ed, '');
            renderLexicalDomFromModel(ed, '');
            if (ed === editor) syncRightSlot();
          }, 10);
        } else if (strictPaste) {
          // Simulate host rejecting deletion and restoring its internal model on next tick
          setTimeout(() => {
            if (!ed.isConnected) return;
            renderLexicalDomFromModel(ed, getEditorModel(ed));
            if (ed === editor) syncRightSlot();
          }, 15);
        }
      }
    });

    ed.addEventListener('input', () => {
      if (strictPaste) {
        // Strict Lexical ignores direct DOM mutation + synthetic Event('input') and reconciles back to model state
        setTimeout(() => {
          if (!ed.isConnected) return;
          renderLexicalDomFromModel(ed, getEditorModel(ed));
          if (ed === editor) syncRightSlot();
        }, 10);
      } else {
        setEditorModel(ed, readEditableText(ed));
        if (ed === editor) syncRightSlot();
      }
    });
  };

  const buildFormShell = (existingEditor?: HTMLElement): HTMLFormElement => {
    const f = document.createElement('form');
    f.addEventListener('submit', e => e.preventDefault());
    Object.assign(f.style, { display: 'block', width: '640px' });

    const liveSpan = document.createElement('span');
    liveSpan.setAttribute('aria-atomic', 'true');
    liveSpan.setAttribute('aria-live', 'polite');

    const grid = document.createElement('div');
    grid.setAttribute('style', '--x-gridTemplateColumns: auto minmax(0, 1fr) auto; display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center;');

    // Col 2: Lexical editor
    const col2 = document.createElement('div');
    col2.setAttribute('style', '--x-minWidth: 0px; --x-gridColumn: 2 / 3; --x-gridRow: 1 / 2; grid-column: 2 / 3; grid-row: 1 / 2; display: flex; align-items: center;');
    col2Inner = document.createElement('div');
    col2Inner.setAttribute('data-dark', '');
    col2Inner.setAttribute('style', '--x-minWidth: 0px; width: 100%;');
    if (existingEditor) {
      editor = existingEditor;
    } else {
      editor = createEditorElement();
      wireEditor(editor);
    }
    col2Inner.appendChild(editor);
    col2.appendChild(col2Inner);

    // Col 1: Leading `+` menu button
    col1 = document.createElement('div');
    col1.setAttribute('style', '--x-gridColumn: 1 / 2; --x-gridRow: 1 / 2; grid-column: 1 / 2; grid-row: 1 / 2; display: flex; flex-direction: row; align-items: center;');
    const plusWrap = document.createElement('div');
    const plusSpan = document.createElement('span');
    const plusBtn = document.createElement('button');
    plusBtn.type = 'button';
    plusBtn.id = 'base-ui-_r_jr_';
    plusBtn.setAttribute('aria-label', '打开输入菜单，以选择工具和上传内容类型');
    plusBtn.setAttribute('aria-haspopup', 'menu');
    plusBtn.setAttribute('aria-expanded', 'false');
    Object.assign(plusBtn.style, { width: '32px', height: '32px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' });
    const plusIconWrap = document.createElement('span');
    const plusIcon = document.createElement('span');
    plusIcon.setAttribute('aria-hidden', 'true');
    plusIcon.textContent = 'plus';
    plusIconWrap.appendChild(plusIcon);
    plusBtn.appendChild(plusIconWrap);
    plusSpan.appendChild(plusBtn);
    plusWrap.appendChild(plusSpan);
    col1.appendChild(plusWrap);

    // Col 3: Mic + Send/Stop slot
    col3 = document.createElement('div');
    col3.setAttribute('style', '--x-gridColumn: 3 / 4; --x-gridRow: 1 / 2; grid-column: 3 / 4; grid-row: 1 / 2; display: flex; flex-direction: row; align-items: center;');
    const modelSlot = document.createElement('div');
    const micWrap = document.createElement('div');
    const micBtn = document.createElement('button');
    micBtn.type = 'button';
    micBtn.setAttribute('aria-label', '语音输入');
    micBtn.setAttribute('aria-keyshortcuts', 'Control+Shift+D');
    micBtn.setAttribute('aria-pressed', 'false');
    Object.assign(micBtn.style, { width: '32px', height: '32px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' });
    const micIcon = document.createElement('span');
    micIcon.setAttribute('aria-hidden', 'true');
    micIcon.textContent = 'mic';
    micBtn.appendChild(micIcon);
    micWrap.appendChild(micBtn);
    col3.append(modelSlot, micWrap);

    grid.append(col2, col1, col3);
    f.append(liveSpan, grid);
    return f;
  };

  form = buildFormShell();
  syncRightSlot();

  const composerDock = document.createElement('div');
  Object.assign(composerDock.style, { display: 'block' });
  composerDock.appendChild(form);

  document.body.append(scroller, composerDock);

  const setDraft = (text: string) => {
    setEditorModel(editor, text);
    renderLexicalDomFromModel(editor, text);
    syncRightSlot();
  };

  let turnCounter = 0;

  return {
    variant: 'capsule',
    root: scroller,
    transcriptHost,
    get editor() {
      return editor;
    },
    getComposerFormOrArea: () => form,
    getSendButton: () => sendBtn,
    getStopButton: () => stopBtn,
    getExpectedButtonContainer: () => col1,
    sentMessages,
    setDraft,
    setStop: (generating: boolean) => {
      stopMode = generating;
      syncRightSlot();
    },
    triggerUserSendViaButton: (text: string) => {
      setDraft(text);
      assert(sendBtn !== null, 'Capsule send button must appear when draft is non-empty');
      clickTrusted(sendBtn!);
    },
    triggerUserSendViaEnter: (text: string) => {
      setDraft(text);
      keydownEnterTrusted(editor);
      sentMessages.push(text);
      setEditorModel(editor, '');
      renderLexicalDomFromModel(editor, '');
      syncRightSlot();
    },
    replaceComposerShellKeepingEditor: () => {
      const nextForm = buildFormShell(editor);
      form.replaceWith(nextForm);
      form = nextForm;
      syncRightSlot();
      return form;
    },
    replaceComposerAndEditor: () => {
      const nextForm = buildFormShell();
      setEditorModel(editor, '');
      form.replaceWith(nextForm);
      form = nextForm;
      syncRightSlot();
      return editor;
    },
    appendUserBubble: (text, opts) => {
      const id = opts?.id ?? `u_${++turnCounter}`;
      const turnWrapper = document.createElement('div');
      turnWrapper.id = id;
      const innerWrap = document.createElement('div');
      const section = document.createElement('section');
      section.setAttribute('aria-label', '你');
      section.setAttribute('data-test-id', 'user-query');
      section.setAttribute('data-turn-content-visibility', 'auto');

      const bubble = document.createElement('div');
      bubble.setAttribute('data-testid', 'user-prompt-bubble');
      bubble.setAttribute('dir', 'ltr');

      const contentHost = document.createElement('div');
      contentHost.setAttribute('data-testid', 'user-prompt-content');
      if (!opts?.emptyShell) {
        if (opts?.paragraphs && opts.paragraphs.length > 0) {
          for (const para of opts.paragraphs) {
            const p = document.createElement('p');
            p.setAttribute('dir', 'ltr');
            p.textContent = para;
            contentHost.appendChild(p);
          }
        } else if (opts?.withPreCode) {
          const p = document.createElement('p');
          p.setAttribute('dir', 'ltr');
          p.textContent = text;
          const pre = document.createElement('pre');
          pre.textContent = opts.withPreCode;
          contentHost.append(p, pre);
        } else {
          const p = document.createElement('p');
          p.setAttribute('dir', 'ltr');
          p.textContent = text;
          contentHost.appendChild(p);
        }
      }

      bubble.appendChild(contentHost);
      section.appendChild(bubble);
      innerWrap.appendChild(section);
      turnWrapper.appendChild(innerWrap);
      transcriptHost.appendChild(turnWrapper);
      return { turnWrapper, userQuery: section, bubble, contentHost };
    },
    appendModelResponseWithJsonl: ({ turnId, toolName, callId, params, settled = true, latest = true, blockId }) => {
      // Remove previous latest-turn-exchange marker when appending a newer turn
      if (latest) {
        transcriptHost.querySelectorAll('[data-testid="latest-turn-exchange"]').forEach(el => {
          el.removeAttribute('data-testid');
        });
      }
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      if (latest) turnWrapper.setAttribute('data-testid', 'latest-turn-exchange');

      const innerWrap = document.createElement('div');
      const section = document.createElement('section');
      section.setAttribute('aria-label', `Gemini（第 ${++turnCounter} 轮）`);
      section.setAttribute('data-test-id', 'model-response');
      if (settled) section.setAttribute('data-turn-status', 'settled');

      const turnBody = document.createElement('div');
      turnBody.setAttribute('data-inline-copy-host', '');
      turnBody.setAttribute('data-model-response-turn-id', `r_${turnId}`);

      const streamBlock = document.createElement('div');
      streamBlock.setAttribute('data-stream-block', 'assistant_boq_bard_application_ast_Code');
      const codeBlock = document.createElement('div');
      codeBlock.setAttribute('data-testid', 'code-block');
      const viewport = document.createElement('div');
      viewport.setAttribute('role', 'region');
      viewport.setAttribute('aria-label', 'jsonl');
      viewport.className = 'base-ui-disable-scrollbar';

      // Reconstructed raw <pre> fixture matching the reporter's rendered code-block structure
      const pre = document.createElement('pre');
      if (blockId) pre.setAttribute('data-block-id', blockId);
      pre.textContent = buildJsonlCallText(toolName, callId, params);

      viewport.appendChild(pre);
      codeBlock.appendChild(viewport);
      streamBlock.appendChild(codeBlock);
      turnBody.appendChild(streamBlock);
      section.appendChild(turnBody);
      innerWrap.appendChild(section);
      turnWrapper.appendChild(innerWrap);
      transcriptHost.appendChild(turnWrapper);

      return { turnWrapper, modelResponse: section, pre };
    },
    appendStreamingModelResponseWithJsonl: ({
      turnId,
      toolName,
      callId,
      params,
      latest = true,
      blockId,
      startEmptyPre = false,
      startWithProseOnly,
    }) => {
      if (latest) {
        transcriptHost.querySelectorAll('[data-testid="latest-turn-exchange"]').forEach(el => {
          el.removeAttribute('data-testid');
        });
      }
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      if (latest) turnWrapper.setAttribute('data-testid', 'latest-turn-exchange');

      const innerWrap = document.createElement('div');
      const section = document.createElement('section');
      section.setAttribute('aria-label', `Gemini（第 ${++turnCounter} 轮）`);
      section.setAttribute('data-test-id', 'model-response');

      const turnBody = document.createElement('div');
      turnBody.setAttribute('data-inline-copy-host', '');
      turnBody.setAttribute('data-model-response-turn-id', `r_${turnId}`);

      let pre: HTMLPreElement | null = null;
      const attachCodeBlockWithPre = (initialText: string): HTMLPreElement => {
        const streamBlock = document.createElement('div');
        streamBlock.setAttribute('data-stream-block', 'assistant_boq_bard_application_ast_Code');
        const codeBlock = document.createElement('div');
        codeBlock.setAttribute('data-testid', 'code-block');
        const viewport = document.createElement('div');
        viewport.setAttribute('role', 'region');
        viewport.setAttribute('aria-label', 'jsonl');
        viewport.className = 'base-ui-disable-scrollbar';

        const created = document.createElement('pre');
        if (blockId) created.setAttribute('data-block-id', blockId);
        created.textContent = initialText;
        viewport.appendChild(created);
        codeBlock.appendChild(viewport);
        streamBlock.appendChild(codeBlock);
        turnBody.appendChild(streamBlock);
        return created;
      };

      if (startWithProseOnly !== undefined) {
        const p = document.createElement('p');
        p.setAttribute('dir', 'ltr');
        p.textContent = startWithProseOnly;
        turnBody.appendChild(p);
      } else {
        pre = attachCodeBlockWithPre(
          startEmptyPre ? '' : buildIncompleteJsonlCallText(toolName, callId, params),
        );
      }

      section.appendChild(turnBody);
      innerWrap.appendChild(section);
      turnWrapper.appendChild(innerWrap);
      transcriptHost.appendChild(turnWrapper);

      return {
        turnWrapper,
        modelResponse: section,
        get pre() {
          return pre;
        },
        startStreaming: () => {
          const text = buildIncompleteJsonlCallText(toolName, callId, params);
          if (!pre) {
            pre = attachCodeBlockWithPre(text);
          } else {
            pre.textContent = text;
          }
          return pre;
        },
        finish: () => {
          const text = buildJsonlCallText(toolName, callId, params);
          if (!pre) {
            pre = attachCodeBlockWithPre(text);
          } else {
            pre.textContent = text;
          }
          section.setAttribute('data-turn-status', 'settled');
        },
        insertStaticCompleteDirectly: () => {
          const text = buildJsonlCallText(toolName, callId, params);
          if (!pre) {
            pre = attachCodeBlockWithPre(text);
          } else {
            pre.textContent = text;
          }
          section.setAttribute('data-turn-status', 'settled');
          return pre;
        },
      };
    },
    appendShorthandModelResponse: ({ turnId, toolName, args, settled = true, latest = true }) => {
      if (latest) {
        transcriptHost.querySelectorAll('[data-testid="latest-turn-exchange"]').forEach(el => {
          el.removeAttribute('data-testid');
        });
      }
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      if (latest) turnWrapper.setAttribute('data-testid', 'latest-turn-exchange');

      const innerWrap = document.createElement('div');
      const section = document.createElement('section');
      section.setAttribute('aria-label', `Gemini（第 ${++turnCounter} 轮）`);
      section.setAttribute('data-test-id', 'model-response');
      if (settled) section.setAttribute('data-turn-status', 'settled');

      const turnBody = document.createElement('div');
      turnBody.setAttribute('data-inline-copy-host', '');
      turnBody.setAttribute('data-model-response-turn-id', `r_${turnId}`);

      const streamBlock = document.createElement('div');
      streamBlock.setAttribute('data-stream-block', 'assistant_boq_bard_application_ast_Code');
      const codeBlock = document.createElement('div');
      codeBlock.setAttribute('data-testid', 'code-block');
      const chromeHeader = document.createElement('div');
      const langSpan = document.createElement('span');
      langSpan.textContent = 'json';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.textContent = '复制代码';
      chromeHeader.append(langSpan, copyBtn);

      const viewport = document.createElement('div');
      viewport.setAttribute('role', 'region');
      viewport.setAttribute('aria-label', 'json');
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify({ tool: toolName, args }, null, 2);
      viewport.appendChild(pre);
      codeBlock.append(chromeHeader, viewport);
      streamBlock.appendChild(codeBlock);
      turnBody.appendChild(streamBlock);
      section.appendChild(turnBody);
      innerWrap.appendChild(section);
      turnWrapper.appendChild(innerWrap);
      transcriptHost.appendChild(turnWrapper);

      return { turnWrapper, modelResponse: section, codeBlock, pre };
    },
  };
}

function mountVariant(variant: UiVariant): MountedGeminiPage {
  return variant === 'legacy' ? mountLegacyPage() : mountCapsulePage();
}

function setupGeminiAdapter(prefs?: Partial<{ autoExecute: boolean; autoInsert: boolean; autoSubmit: boolean }>): GeminiAdapter {
  const adapter = new GeminiAdapter();
  const noop = () => {};
  (adapter as any).context = {
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    eventBus: { emit: noop, on: noop, off: noop },
    stores: { ui: useUIStore.getState(), tool: useToolStore.getState() },
  };
  useUIStore.setState(state => ({
    ...state,
    preferences: {
      ...state.preferences,
      autoExecute: prefs?.autoExecute ?? true,
      autoInsert: prefs?.autoInsert ?? true,
      autoSubmit: prefs?.autoSubmit ?? true,
      autoDiscovery: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
    },
  }));
  useToolStore.setState(state => ({
    ...state,
    availableTools: [
      { name: 'webcodex.list_projects', description: 'List projects', schema: '{}' },
      { name: 'webcodex.read_files', description: 'Read files', schema: '{}' },
    ],
    enabledTools: new Set(['webcodex.list_projects', 'webcodex.read_files']),
  }));
  useAdapterStore.setState(state => ({
    ...state,
    activeAdapterName: adapter.name,
    lastAdapterError: null,
    getActiveAdapter: () => ({
      plugin: adapter,
      instance: adapter,
      status: 'active',
    }),
  }) as any);
  return adapter;
}

const syncGeminiRendererConfig = (): void => {
  Object.assign(CONFIG, getConfig());
};

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    localStorage.clear();
    performanceCleanup.clearAllCaches();
    (window as any).__mcpExecPending = 0;
    (window as any).__mcpAutoExecScheduled = 0;
    renderedFunctionBlocks.clear();
    renderedFunctionResults.clear();
    inputChips.teardown();
    automationService.cleanup();
    stopDirectMonitoring();
    stopFunctionResultMonitoring();
    stopStalledStreamDetection();
    cleanupGeminiShorthandRecovery();
    instructionsState.instructions = '';
    abruptlyEndedStreams.clear();
    completedStreams.clear();
    streamingObservers.forEach(o => o.disconnect());
    streamingObservers.clear();
    streamingLastUpdated.clear();
    resetGeminiTurnGateForTests();
    resetGeminiShorthandRecoveryForTests();
    resetGeminiRecoveryBudgetForTests();
    await fn();
    results.push({ name, pass: true });
  } catch (err: any) {
    results.push({ name, pass: false, error: err?.stack || String(err) });
  } finally {
    delete (window as any).mcpClient;
    delete (window as any).__mcpAutomationState;
    performanceCleanup.clearAllCaches();
    (window as any).__mcpExecPending = 0;
    (window as any).__mcpAutoExecScheduled = 0;
    inputChips.teardown();
    automationService.cleanup();
    stopDirectMonitoring();
    stopFunctionResultMonitoring();
    stopStalledStreamDetection();
    cleanupGeminiShorthandRecovery();
    instructionsState.instructions = '';
    resetGeminiTurnGateForTests();
    resetGeminiShorthandRecoveryForTests();
    resetGeminiRecoveryBudgetForTests();
  }
}

async function main() {
  window.__setMockHost('gemini.google.com');
  syncGeminiRendererConfig();

  const variants: UiVariant[] = ['legacy', 'capsule'];

  // 1a. MCP button insertion point
  for (const variant of variants) {
    await runTest(`[${variant}] Finds MCP button insertion point in leading actions row`, async () => {
      window.__setMockPath(`/app/chat-insertion-${variant}`);
      const page = mountVariant(variant);
      const adapter = setupGeminiAdapter();

      const insertionPoint = (adapter as any).findButtonInsertionPoint() as { container: Element; insertAfter: Element | null } | null;
      assert(
        insertionPoint !== null,
        `[${variant}] findButtonInsertionPoint() returned null (would fail with "Could not find insertion point after 15 attempts")`,
      );
      assert(
        insertionPoint!.container === page.getExpectedButtonContainer(),
        `[${variant}] expected insertion container to be leading actions row, got <${insertionPoint!.container.tagName.toLowerCase()}>`,
      );
    });
  }

  // 1b. Real Send / Stop control recognition (using reporter's exact button attributes)
  for (const variant of variants) {
    await runTest(`[${variant}] Recognizes real Send and Stop controls without confusing Stop for Send`, async () => {
      window.__setMockPath(`/app/chat-controls-${variant}`);
      const page = mountVariant(variant);
      const adapter = setupGeminiAdapter();

      // Non-empty draft -> Send button visible and recognized
      page.setDraft('test');
      const sendBtn = page.getSendButton();
      assert(sendBtn !== null, `[${variant}] Send button should exist when draft is "test"`);
      assert(adapter.matchesNativeSendControl(sendBtn) === true, `[${variant}] adapter must match real Send button`);
      assert(adapter.isGenerating() === false, `[${variant}] isGenerating() must be false when idle`);

      // Generating state -> Stop button recognized and NOT matched as Send
      page.setStop(true);
      const stopBtn = page.getStopButton();
      assert(stopBtn !== null, `[${variant}] Stop button should exist while generating`);
      assert(adapter.isGenerating() === true, `[${variant}] adapter.isGenerating() must detect Stop button`);
      assert(hasVisibleGeminiStopControl() === true, `[${variant}] turn gate must detect Stop button`);
      assert(adapter.matchesNativeSendControl(stopBtn) === false, `[${variant}] Stop button must never match Send`);
    });
  }

  // 2a. First-turn /app -> /app/<id> migration (shell preserved AND shell replaced keeping editor)
  for (const variant of variants) {
    for (const replaceShell of [false, true]) {
      const shellLabel = replaceShell ? 'shell replaced keeping editor' : 'composer intact';
      await runTest(`[${variant}] First-turn /app -> /app/<id> migration (${shellLabel}) executes and submits once`, async () => {
        window.__setMockPath('/app');
        const page = mountVariant(variant);
        setupGeminiAdapter();
        initializeGeminiTurnGate();
        await automationService.initialize();
        startDirectMonitoring();

        const calls: string[] = [];
        (window as any).mcpClient = {
          isReady: () => true,
          callTool: async (name: string) => {
            calls.push(name);
            return `ok:${name}`;
          },
        };

        page.triggerUserSendViaButton('List my projects');
        // Platform allocates formal conversation ID on first turn
        history.replaceState({}, '', `/app/first-turn-${variant}-${replaceShell ? 'shell' : 'intact'}`);
        if (replaceShell) {
          page.replaceComposerShellKeepingEditor();
        }
        page.appendUserBubble('List my projects', { id: 'u_first_1' });
        page.appendModelResponseWithJsonl({
          turnId: 'm_first_1',
          toolName: 'webcodex.list_projects',
          callId: 1,
          params: {},
        });

        await waitFor(
          () => calls.length >= 1 && page.sentMessages.length >= 2,
          5000,
          `[${variant}/${shellLabel}] timed out waiting for first-turn execution+auto-submit: ${summarizeRun(calls, page.sentMessages)}`,
        );
        await sleep(300);

        // sentMessages[0] is the initial user prompt; sentMessages[1] is the auto-submitted tool result
        const resultMsgs = page.sentMessages.slice(1);
        assert(calls.length === 1 && calls[0] === 'webcodex.list_projects', `[${variant}/${shellLabel}] expected 1 call, got ${summarizeRun(calls, page.sentMessages)}`);
        assert(resultMsgs.length === 1 && resultMsgs[0].includes('<function_result') && resultMsgs[0].includes('ok:webcodex.list_projects'), `[${variant}/${shellLabel}] expected 1 result message, got ${summarizeRun(calls, page.sentMessages)}`);
      });
    }
  }

  // 2b. First-turn /app -> /app/<id> where editor node is ALSO replaced with NO continuity evidence -> fail closed (0 executions)
  for (const variant of variants) {
    await runTest(`[${variant}] First-turn /app -> /app/<id> with replaced editor and no continuity evidence fails closed (0 executions)`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `ok:${name}`;
        },
      };

      page.triggerUserSendViaButton('Start task');
      history.replaceState({}, '', `/app/replaced-editor-${variant}`);
      page.replaceComposerAndEditor();
      page.appendUserBubble('Start task', { id: 'u_rep_1' });
      page.appendModelResponseWithJsonl({
        turnId: 'm_rep_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        settled: true,
        latest: true,
      });

      await sleep(1200);
      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 0 && resultMsgs.length === 0,
        `[${variant}] replaced editor with no continuity evidence must fail closed, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 2b-pos-a. First-turn /app -> /app/<id> with replaced editor + live-streaming continuity (visible Stop + incomplete -> complete stream) -> executes once
  for (const variant of variants) {
    await runTest(`[${variant}] First-turn /app -> /app/<id> with replaced editor still executes once when live-streaming continuity is present`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `ok-live-continuity:${name}`;
        },
      };

      page.triggerUserSendViaButton('Start live task');
      // Platform assigns formal chat ID and replaces landing composer+editor in the same commit where Stop + streaming response mount
      history.replaceState({}, '', `/app/replaced-editor-live-${variant}`);
      page.replaceComposerAndEditor();
      page.setStop(true);
      page.appendUserBubble('Start live task', { id: 'u_rep_live_1' });
      const stream = page.appendStreamingModelResponseWithJsonl({
        turnId: 'm_rep_live_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
      });

      await sleep(160);
      assert(calls.length === 0, `[${variant}] Incomplete streaming block must not execute early`);

      // Stream finishes and Stop clears
      stream.finish();
      await sleep(80);
      page.setStop(false);

      await waitFor(
        () => calls.length >= 1 && page.sentMessages.length >= 2,
        5000,
        `[${variant}] Replaced editor with live-streaming continuity should execute & submit once: ${summarizeRun(calls, page.sentMessages)}`,
      );
      await sleep(300);

      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 1 && calls[0] === 'webcodex.list_projects',
        `[${variant}] Expected 1 call with live-streaming continuity, got ${summarizeRun(calls, page.sentMessages)}`,
      );
      assert(
        resultMsgs.length === 1 && resultMsgs[0].includes('ok-live-continuity:webcodex.list_projects'),
        `[${variant}] Expected 1 auto-submitted result with live-streaming continuity, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 2b-pos-b. First-turn /app -> /app/<id> with replaced editor + surviving origin modelResponse continuity -> executes & submits once
  for (const variant of variants) {
    await runTest(`[${variant}] First-turn /app -> /app/<id> with replaced editor preserves execution when origin modelResponse survives connected`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      let releaseTool!: () => void;
      const held = new Promise<void>(resolve => {
        releaseTool = resolve;
      });
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          await held;
          return `ok-origin-survived:${name}`;
        },
      };

      page.triggerUserSendViaButton('Start task before dock swap');
      page.appendUserBubble('Start task before dock swap', { id: 'u_rep_surv_1' });
      const originReply = page.appendModelResponseWithJsonl({
        turnId: 'm_rep_surv_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
      });

      await waitFor(
        () => calls.length === 1,
        3000,
        `[${variant}] Origin reply on /app should start tool execution`,
      );

      // Platform transitions /app -> /app/<id> and swaps centered landing composer/editor for bottom dock while originReply stays connected
      history.replaceState({}, '', `/app/replaced-editor-survived-${variant}`);
      page.replaceComposerAndEditor();
      assert(originReply.modelResponse.isConnected, `[${variant}] origin modelResponse must remain connected`);
      releaseTool();

      await waitFor(
        () => page.sentMessages.length >= 2,
        5000,
        `[${variant}] Surviving origin reply should complete auto-submit into replacement editor: ${summarizeRun(calls, page.sentMessages)}`,
      );
      await sleep(300);

      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 1 && resultMsgs.length === 1 && resultMsgs[0].includes('ok-origin-survived:webcodex.list_projects'),
        `[${variant}] Expected 1 call and 1 result after origin-survived dock swap, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 2b-pos-c (Stage 3 P1): Replaced editor where an empty <pre> shell mounts FIRST under Stop, then streams incomplete -> complete
  for (const variant of variants) {
    await runTest(`[${variant}] First-turn /app -> /app/<id> with replaced editor executes once when empty <pre> shell streams tool call one tick later`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `ok-empty-pre-shell:${name}`;
        },
      };

      page.triggerUserSendViaButton('Start empty-pre task');
      history.replaceState({}, '', `/app/replaced-editor-empty-pre-${variant}`);
      page.replaceComposerAndEditor();
      page.setStop(true);
      page.appendUserBubble('Start empty-pre task', { id: 'u_rep_empty_pre' });
      const stream = page.appendStreamingModelResponseWithJsonl({
        turnId: 'm_rep_empty_pre',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        startEmptyPre: true,
      });

      // Let spaNavigation's domObserver + interval run invalidation while <pre> is still completely blank
      await sleep(200);
      assert(calls.length === 0, `[${variant}] Empty <pre> shell must not execute`);

      // One tick later: same <pre> transitions blank -> incomplete tool call -> closed tool call
      stream.startStreaming();
      await sleep(160);
      assert(calls.length === 0, `[${variant}] Incomplete streamed call must not execute before closing`);
      stream.finish();
      await sleep(80);
      page.setStop(false);

      await waitFor(
        () => calls.length >= 1 && page.sentMessages.length >= 2,
        5000,
        `[${variant}] Empty <pre> shell streaming after editor replacement should execute & submit once: ${summarizeRun(calls, page.sentMessages)}`,
      );
      await sleep(300);

      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 1 && calls[0] === 'webcodex.list_projects',
        `[${variant}] Expected 1 call after empty <pre> shell stream, got ${summarizeRun(calls, page.sentMessages)}`,
      );
      assert(
        resultMsgs.length === 1 && resultMsgs[0].includes('ok-empty-pre-shell:webcodex.list_projects'),
        `[${variant}] Expected 1 returned result after empty <pre> shell stream, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 2b-pos-d (Stage 3 P1): Replaced editor where prose-only response shell mounts FIRST under Stop, then appends streaming <pre>
  for (const variant of variants) {
    await runTest(`[${variant}] First-turn /app -> /app/<id> with replaced editor executes once when prose-only reply shell later streams a tool block`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `ok-prose-shell:${name}`;
        },
      };

      page.triggerUserSendViaButton('Start prose-first task');
      history.replaceState({}, '', `/app/replaced-editor-prose-shell-${variant}`);
      page.replaceComposerAndEditor();
      page.setStop(true);
      page.appendUserBubble('Start prose-first task', { id: 'u_rep_prose' });
      const stream = page.appendStreamingModelResponseWithJsonl({
        turnId: 'm_rep_prose',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        startWithProseOnly: '好的，我先查询当前项目列表：',
      });

      await sleep(200);
      stream.startStreaming();
      await sleep(160);
      assert(calls.length === 0, `[${variant}] Incomplete streamed call after prose must not execute early`);
      stream.finish();
      await sleep(80);
      page.setStop(false);

      await waitFor(
        () => calls.length >= 1 && page.sentMessages.length >= 2,
        5000,
        `[${variant}] Prose-first shell streaming after editor replacement should execute & submit once: ${summarizeRun(calls, page.sentMessages)}`,
      );
      await sleep(300);

      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 1 && resultMsgs.length === 1 && resultMsgs[0].includes('ok-prose-shell:webcodex.list_projects'),
        `[${variant}] Expected 1 call and 1 result after prose-first shell stream, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 2b-neg-static-after-shell (Stage 3 P1 negative control): Spared empty shell must STILL fail closed (0 exec) if a complete card appears without streaming
  for (const variant of variants) {
    await runTest(`[${variant}] Spared empty reply shell after replaced editor still executes 0 times when complete card appears without live streaming`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `must-not-run:${name}`;
        },
      };

      page.triggerUserSendViaButton('Check negative control');
      history.replaceState({}, '', `/app/replaced-editor-static-shell-${variant}`);
      page.replaceComposerAndEditor();
      page.setStop(true);
      page.appendUserBubble('Check negative control', { id: 'u_rep_static_shell' });
      const stream = page.appendStreamingModelResponseWithJsonl({
        turnId: 'm_rep_static_shell',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        startEmptyPre: true,
      });

      await sleep(200);
      // Stop clears without any incomplete streaming ever occurring, then a complete static call is dropped in
      page.setStop(false);
      stream.insertStaticCompleteDirectly();

      await sleep(1000);
      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 0 && resultMsgs.length === 0,
        `[${variant}] Unstreamed complete card inside spared empty shell must execute 0 times, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 2b-neg-settled-incomplete-example (Stage 3 re-review P1): Two settled replies (plain code vs unclosed function_call_start example) must BOTH be classified historical
  await runTest('[capsule] Settled reply mentioning unclosed function_call_start is classified historical alongside plain settled reply', async () => {
    window.__setMockPath('/app');
    const page = mountCapsulePage();
    setupGeminiAdapter();
    initializeGeminiTurnGate();
    await automationService.initialize();

    page.triggerUserSendViaButton('Trigger route transition');
    history.replaceState({}, '', '/app/settled-classification-capsule');
    page.replaceComposerAndEditor();
    page.setStop(true);

    // Mount two settled capsule model responses: one plain code block, one quoting an unclosed function_call_start marker
    const makeSettledReply = (turnId: string, codeText: string) => {
      const turnWrapper = document.createElement('div');
      turnWrapper.id = turnId;
      const innerWrap = document.createElement('div');
      const section = document.createElement('section');
      section.setAttribute('data-test-id', 'model-response');
      section.setAttribute('data-turn-status', 'settled');
      const turnBody = document.createElement('div');
      turnBody.setAttribute('data-model-response-turn-id', `r_${turnId}`);
      const pre = document.createElement('pre');
      pre.textContent = codeText;
      turnBody.appendChild(pre);
      section.appendChild(turnBody);
      innerWrap.appendChild(section);
      turnWrapper.appendChild(innerWrap);
      page.transcriptHost.appendChild(turnWrapper);
      return { section, pre };
    };

    const plainSettled = makeSettledReply('m_settled_plain', 'console.log("plain example");');
    const markerSettled = makeSettledReply(
      'm_settled_marker',
      '{"type":"function_call_start","name":"webcodex.list_projects","call_id":1}',
    );

    // Wait for spaNavigation invalidation snapshot to run while Stop is visible
    await sleep(220);

    assert(
      isGeminiResponseHistorical(plainSettled.section) === true,
      '[capsule] Plain settled reply must be classified historical',
    );
    assert(
      isGeminiResponseHistorical(markerSettled.section) === true &&
        isGeminiResponseHistorical(markerSettled.pre) === true,
      '[capsule] Settled reply mentioning unclosed function_call_start must ALSO be classified historical',
    );
  });

  // 2c. Negative control: submitting on /app then user clicking into an existing history conversation with settled + latest-turn-exchange -> 0 executions
  for (const variant of variants) {
    await runTest(`[${variant}] Clicking into existing history chat after /app submit executes 0 times despite latest-turn-exchange & settled`, async () => {
      window.__setMockPath('/app');
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `ok:${name}`;
        },
      };

      // Add a sidebar history link so spaNavigation records a real user navigation intent
      const nav = document.createElement('nav');
      const historyLink = document.createElement('a');
      historyLink.setAttribute('href', `/app/history-existing-${variant}`);
      historyLink.setAttribute('data-test-id', 'conversation');
      historyLink.textContent = 'Old chat';
      historyLink.addEventListener('click', e => {
        e.preventDefault();
        history.pushState({}, '', `/app/history-existing-${variant}`);
      });
      nav.appendChild(historyLink);
      document.body.appendChild(nav);

      page.triggerUserSendViaButton('New prompt on landing');
      clickTrusted(historyLink);

      // Existing history page renders a settled latest-turn-exchange with a valid turn ID
      page.appendUserBubble('Old prompt', { id: 'u_hist_1' });
      page.appendModelResponseWithJsonl({
        turnId: 'm_hist_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        settled: true,
        latest: true,
      });

      await sleep(1200);
      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 0 && resultMsgs.length === 0,
        `[${variant}] existing history chat after user click must execute 0 times, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 3. Two consecutive new tool turns (reusing call_id=1) + historical turn-1 remount between turns
  for (const variant of variants) {
    await runTest(`[${variant}] Two consecutive tool turns each execute and submit once while remounted turn-1 stays at 0 replays`, async () => {
      window.__setMockPath(`/app/two-turns-${variant}`);
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `result:${name}:${calls.length}`;
        },
      };

      // Turn 1: user sends prompt -> model emits webcodex.list_projects (call_id=1)
      page.triggerUserSendViaButton('Inspect workspace');
      page.appendUserBubble('Inspect workspace', { id: 'u_t1' });
      const turn1 = page.appendModelResponseWithJsonl({
        turnId: 'm_t1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
      });

      await waitFor(
        () => calls.length === 1 && page.sentMessages.length === 2,
        5000,
        `[${variant}] Turn 1 failed to execute & auto-submit: ${summarizeRun(calls, page.sentMessages)}`,
      );
      assert(
        page.sentMessages[1].includes('result:webcodex.list_projects:1'),
        `[${variant}] Turn 1 sent message missing result: ${JSON.stringify(page.sentMessages[1])}`,
      );

      // Host renders the sent tool-result user bubble
      page.appendUserBubble(page.sentMessages[1], { id: 'u_t2_result' });

      // Simulate React/host remounting Turn 1's response node with same turnId before Turn 2 arrives
      turn1.turnWrapper.remove();
      page.appendModelResponseWithJsonl({
        turnId: 'm_t1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        latest: false,
      });

      await sleep(400);
      assert(
        calls.length === 1,
        `[${variant}] Remounted Turn 1 reply must NOT replay, got ${summarizeRun(calls, page.sentMessages)}`,
      );

      // Turn 2: model emits webcodex.read_files reusing call_id=1
      page.appendModelResponseWithJsonl({
        turnId: 'm_t2',
        toolName: 'webcodex.read_files',
        callId: 1,
        params: { paths: 'README.md' },
      });

      await waitFor(
        () => calls.length === 2 && page.sentMessages.length === 3,
        5000,
        `[${variant}] Turn 2 failed to execute & auto-submit: ${summarizeRun(calls, page.sentMessages)}`,
      );
      await sleep(300);

      assert(
        calls.length === 2 && calls[0] === 'webcodex.list_projects' && calls[1] === 'webcodex.read_files',
        `[${variant}] Expected exactly 2 ordered tool calls, got ${summarizeRun(calls, page.sentMessages)}`,
      );
      assert(
        page.sentMessages.length === 3 && page.sentMessages[2].includes('result:webcodex.read_files:2'),
        `[${variant}] Expected 2 auto-submitted result messages, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 4. Reloaded historical chat (with latest-turn-exchange & settled) -> 0 auto-executions; manual Run works with 0 auto-sends
  for (const variant of variants) {
    await runTest(`[${variant}] Reloaded history chat executes 0 times automatically and manual Run skips auto-send`, async () => {
      window.__setMockPath(`/app/reload-history-${variant}`);
      const page = mountVariant(variant);
      // Pre-existing historical turn already in DOM on load
      page.appendUserBubble('Historical request', { id: 'u_reload_1' });
      const hist = page.appendModelResponseWithJsonl({
        turnId: 'm_reload_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        settled: true,
        latest: true,
      });

      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `hist-res:${name}`;
        },
      };

      // Also simulate late remount/hydration of the historical card
      hist.turnWrapper.remove();
      page.appendModelResponseWithJsonl({
        turnId: 'm_reload_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
        settled: true,
        latest: true,
      });

      await sleep(1000);
      assert(
        calls.length === 0 && page.sentMessages.length === 0,
        `[${variant}] Reloaded history card must auto-execute 0 times, got ${summarizeRun(calls, page.sentMessages)}`,
      );

      // Manual Run on historical card must execute once locally but skip auto-delivery (0 sent messages)
      const runBtn = document.querySelector<HTMLButtonElement>('.function-block .execute-button');
      assert(runBtn !== null, `[${variant}] Historical card must still render manual Run button`);
      clickTrusted(runBtn!);
      await waitFor(() => calls.length === 1, 2000, `[${variant}] Manual Run on historical card did not execute`);
      await sleep(1600);
      assert(
        calls.length === 1 && page.sentMessages.length === 0 && !inputChips.hasPendingChips(),
        `[${variant}] Manual Run on historical card must NOT auto-insert/auto-send, got ${summarizeRun(calls, page.sentMessages)}, pendingChips=${inputChips.hasPendingChips()}`,
      );
    });
  }

  // 5. Reporter control path: fresh unrefreshed card with autoExecute off -> manual Run executes & auto-sends once
  for (const variant of variants) {
    await runTest(`[${variant}] Fresh unrefreshed card manual Run control executes and auto-submits once`, async () => {
      window.__setMockPath(`/app/manual-fresh-${variant}`);
      const page = mountVariant(variant);
      setupGeminiAdapter({ autoExecute: false, autoInsert: true, autoSubmit: true });
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `manual-ok:${name}`;
        },
      };

      page.triggerUserSendViaButton('Manual run check');
      page.appendUserBubble('Manual run check', { id: 'u_man_1' });
      page.appendModelResponseWithJsonl({
        turnId: 'm_man_1',
        toolName: 'webcodex.list_projects',
        callId: 1,
        params: {},
      });

      await waitFor(
        () => document.querySelector('.function-block .execute-button') !== null,
        2000,
        `[${variant}] Tool card did not render`,
      );
      await sleep(400);
      assert(calls.length === 0, `[${variant}] autoExecute=false should not auto-run, got ${calls.length}`);

      const runBtn = document.querySelector<HTMLButtonElement>('.function-block .execute-button')!;
      clickTrusted(runBtn);

      await waitFor(
        () => calls.length === 1 && page.sentMessages.length === 2,
        5000,
        `[${variant}] Manual Run on fresh card failed to auto-submit result: ${summarizeRun(calls, page.sentMessages)}`,
      );
      assert(
        page.sentMessages[1].includes('manual-ok:webcodex.list_projects'),
        `[${variant}] Manual Run sent message missing result: ${JSON.stringify(page.sentMessages[1])}`,
      );
    });
  }

  // 6. User-bubble tool example must execute 0 times even in an armed turn
  for (const variant of variants) {
    await runTest(`[${variant}] Tool call example pasted inside user message bubble executes 0 times`, async () => {
      window.__setMockPath(`/app/user-bubble-example-${variant}`);
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      startDirectMonitoring();

      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return `must-not-run:${name}`;
        },
      };

      const exampleJsonl = buildJsonlCallText('webcodex.list_projects', 1, {});
      page.triggerUserSendViaButton('Here is an example tool call');
      page.appendUserBubble('Here is an example tool call', {
        id: 'u_ex_1',
        withPreCode: exampleJsonl,
      });

      await sleep(1000);
      const resultMsgs = page.sentMessages.slice(1);
      assert(
        calls.length === 0 && resultMsgs.length === 0,
        `[${variant}] Tool example inside user message bubble must execute 0 times, got ${summarizeRun(calls, page.sentMessages)}`,
      );
    });
  }

  // 7a. Basic tool-result, system-instruction, and reminder folding via real CONFIG + processFunctionResults
  for (const variant of variants) {
    await runTest(`[${variant}] Basic result, system-message, and reminder folding via real CONFIG`, async () => {
      window.__setMockPath(`/app/result-fold-basic-${variant}`);
      syncGeminiRendererConfig();
      const page = mountVariant(variant);
      setupGeminiAdapter();

      const resBubble = page.appendUserBubble('<function_result call_id="1">basic-payload</function_result>', {
        id: 'u_fold_basic',
      });
      const origResP = resBubble.contentHost.querySelector('p');
      const sysBubble = page.appendUserBubble(
        "[SuperAssistant tools — provided by the user's browser extension]\n<system>tools</system>",
        { id: 'u_fold_sys' },
      );
      const origSysP = sysBubble.contentHost.querySelector('p');
      const remBubble = page.appendUserBubble(
        '[MCP SuperAssistant reminder]\nEmit raw JSONL tool calls.',
        { id: 'u_fold_rem' },
      );
      const origRemP = remBubble.contentHost.querySelector('p');

      processFunctionResults();

      const resCards = resBubble.userQuery.querySelectorAll<HTMLElement>('.function-result-container');
      const sysCards = sysBubble.userQuery.querySelectorAll<HTMLElement>('.system-message-container');
      const remCards = remBubble.userQuery.querySelectorAll<HTMLElement>('.system-message-container');
      assert(resCards.length === 1, `[${variant}] Expected 1 folded tool result card, got ${resCards.length}`);
      assert(sysCards.length === 1, `[${variant}] Expected 1 folded system message card, got ${sysCards.length}`);
      assert(remCards.length === 1, `[${variant}] Expected 1 folded reminder card, got ${remCards.length}`);

      assert(isElementVisiblyRendered(resCards[0]), `[${variant}] Tool result card must be visibly rendered`);
      assert(isElementVisiblyRendered(sysCards[0]), `[${variant}] System card must be visibly rendered`);
      assert(isElementVisiblyRendered(remCards[0]), `[${variant}] Reminder card must be visibly rendered`);

      // Verify expand interaction works on the folded card
      const expandBtn = resCards[0].querySelector<HTMLButtonElement>('.expand-button');
      assert(expandBtn !== null, `[${variant}] Folded result card must have expand button`);
      expandBtn!.click();
      assert(resCards[0].classList.contains('expanded'), `[${variant}] Clicking expand must expand folded result card`);

      if (variant === 'capsule') {
        for (const [label, origP, host] of [
          ['tool-result', origResP, resBubble.contentHost],
          ['system', origSysP, sysBubble.contentHost],
          ['reminder', origRemP, remBubble.contentHost],
        ] as const) {
          assert(
            origP !== null && origP.isConnected && origP.parentElement === host,
            `[capsule/${label}] React host child <p> must remain connected inside user-prompt-content (non-destructive folding)`,
          );
          assert(
            getComputedStyle(host).display === 'none',
            `[capsule/${label}] Original user-prompt-content must be hidden non-destructively`,
          );
        }
      }
    });
  }

  // 7b. Result folding lifecycle driven through REAL startFunctionResultMonitoring() MutationObserver
  for (const variant of variants) {
    await runTest(`[${variant}] Result folding observer lifecycle handles late content, mixed prompt+result, host replacement, and remount`, async () => {
      window.__setMockPath(`/app/result-fold-lifecycle-${variant}`);
      syncGeminiRendererConfig();
      const page = mountVariant(variant);
      setupGeminiAdapter();
      startFunctionResultMonitoring();

      // 1) Empty shell mounted first -> observer must NOT blacklist it; late <function_result> folds automatically into 1 card
      const late = page.appendUserBubble('', { id: 'u_fold_late', emptyShell: true });
      await sleep(60);
      assert(
        late.userQuery.querySelectorAll('.function-result-container').length === 0,
        `[${variant}] Empty shell must have 0 cards before content arrives`,
      );
      assert(isElementVisiblyRendered(late.contentHost), `[${variant}] Empty shell must remain visible before folding`);

      const pLate = document.createElement('p');
      pLate.setAttribute('dir', 'ltr');
      pLate.textContent = '<function_result call_id="1">late-payload</function_result>';
      late.contentHost.appendChild(pLate);

      await waitFor(
        () => late.userQuery.querySelectorAll('.function-result-container').length === 1,
        2000,
        `[${variant}] Real observer must fold empty shell once late <function_result> arrives`,
      );
      const lateCard = late.userQuery.querySelector<HTMLElement>('.function-result-container')!;
      assert(isElementVisiblyRendered(lateCard), `[${variant}] Late-folded result card must be visibly rendered`);
      if (variant === 'capsule') {
        assert(
          pLate.isConnected && pLate.parentElement === late.contentHost,
          '[capsule] React host child <p> must remain connected inside user-prompt-content',
        );
        assert(getComputedStyle(late.contentHost).display === 'none', '[capsule] Folded user-prompt-content must be hidden');
      }

      // 2) Mixed multi-paragraph ordinary prompt + <function_result> keeps ordinary user prompt visibly readable
      const mixed = page.appendUserBubble('', {
        id: 'u_fold_mixed',
        paragraphs: [
          'Please inspect this output',
          '---',
          '<function_result call_id="2">mixed-payload</function_result>',
        ],
      });
      const mixedOrigParagraphs = Array.from(mixed.contentHost.querySelectorAll('p'));
      await waitFor(
        () => mixed.userQuery.querySelectorAll('.function-result-container').length === 1,
        2000,
        `[${variant}] Real observer must fold mixed prompt+result bubble`,
      );
      const mixedUserTextEl = mixed.userQuery.querySelector<HTMLElement>('.function-result-user-text');
      assert(
        mixedUserTextEl !== null && isElementVisiblyRendered(mixedUserTextEl),
        `[${variant}] Ordinary prompt wrapper (.function-result-user-text) must be visibly rendered`,
      );
      const visiblePromptText = (mixedUserTextEl!.textContent || '').trim();
      assert(
        visiblePromptText === 'Please inspect this output',
        `[${variant}] Ordinary prompt sent alongside <function_result> must remain cleanly readable without divider/tag, got ${JSON.stringify(visiblePromptText)}`,
      );
      if (variant === 'capsule') {
        assert(
          mixedOrigParagraphs.length === 3 &&
            mixedOrigParagraphs.every(p => p.isConnected && p.parentElement === mixed.contentHost),
          '[capsule] All original React <p> nodes in mixed bubble must remain connected inside user-prompt-content',
        );
        assert(getComputedStyle(mixed.contentHost).display === 'none', '[capsule] Mixed user-prompt-content must be hidden');
      }

      // 2b (Stage 3 P2): Ordinary prompt placed AFTER <function_result> must remain visibly readable after folding & expanding
      const trailingMixed = page.appendUserBubble('', {
        id: 'u_fold_trailing_mixed',
        paragraphs: [
          '<function_result call_id="4">trailing-payload</function_result>',
          'Please summarize the projects above',
        ],
      });
      const trailingOrigParagraphs = Array.from(trailingMixed.contentHost.querySelectorAll('p'));
      await waitFor(
        () => trailingMixed.userQuery.querySelectorAll('.function-result-container').length === 1,
        2000,
        `[${variant}] Real observer must fold bubble where ordinary prompt follows <function_result>`,
      );
      const trailingCard = trailingMixed.userQuery.querySelector<HTMLElement>('.function-result-container')!;
      trailingCard.querySelector<HTMLButtonElement>('.expand-button')!.click();
      assert(trailingCard.classList.contains('expanded'), `[${variant}] Trailing mixed result card should expand`);
      const trailingUserTextEl = trailingMixed.userQuery.querySelector<HTMLElement>('.function-result-user-text');
      assert(
        trailingUserTextEl !== null && isElementVisiblyRendered(trailingUserTextEl),
        `[${variant}] Trailing ordinary prompt after <function_result> must be visibly rendered`,
      );
      assert(
        (trailingUserTextEl!.textContent || '').trim() === 'Please summarize the projects above',
        `[${variant}] Trailing prompt text mismatch, got ${JSON.stringify(trailingUserTextEl?.textContent)}`,
      );
      assert(
        (trailingCard.compareDocumentPosition(trailingUserTextEl!) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        `[${variant}] Trailing prompt must render AFTER the folded result card`,
      );
      if (variant === 'capsule') {
        assert(
          trailingOrigParagraphs.length === 2 &&
            trailingOrigParagraphs.every(p => p.isConnected && p.parentElement === trailingMixed.contentHost),
          '[capsule] Original React <p> nodes in trailing-prompt bubble must stay connected inside user-prompt-content',
        );
      }

      // 2c (Stage 3 P2): Ordinary prompts BOTH before AND after <function_result> stay visible in reading order
      const surroundedMixed = page.appendUserBubble('', {
        id: 'u_fold_surrounded_mixed',
        paragraphs: [
          'Context before',
          '---',
          '<function_result call_id="5">surrounded-payload</function_result>',
          '---',
          'Question after',
        ],
      });
      await waitFor(
        () => surroundedMixed.userQuery.querySelectorAll('.function-result-container').length === 1,
        2000,
        `[${variant}] Real observer must fold bubble with text both before and after <function_result>`,
      );
      const surroundedCard = surroundedMixed.userQuery.querySelector<HTMLElement>('.function-result-container')!;
      const surroundedTexts = Array.from(
        surroundedMixed.userQuery.querySelectorAll<HTMLElement>('.function-result-user-text'),
      );
      assert(
        surroundedTexts.length === 2 &&
          surroundedTexts.every(el => isElementVisiblyRendered(el)) &&
          (surroundedTexts[0].textContent || '').trim() === 'Context before' &&
          (surroundedTexts[1].textContent || '').trim() === 'Question after',
        `[${variant}] Expected visible leading + trailing prompts around card, got ${JSON.stringify(surroundedTexts.map(el => el.textContent))}`,
      );
      assert(
        (surroundedTexts[0].compareDocumentPosition(surroundedCard) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
          (surroundedCard.compareDocumentPosition(surroundedTexts[1]) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        `[${variant}] Leading prompt -> card -> trailing prompt order must be preserved`,
      );

      // 2d (Stage 3 re-review P2): Question interleaved BETWEEN two <function_result> blocks keeps native bubble in exact reading order, while pure multi-result still folds
      const interleaved = page.appendUserBubble('', {
        id: 'u_fold_interleaved',
        paragraphs: [
          '<function_result call_id="6">result-A</function_result>',
          'Question specifically about result A',
          '<function_result call_id="7">result-B</function_result>',
        ],
      });
      await sleep(80);
      assert(
        interleaved.userQuery.querySelectorAll('.function-result-container').length === 0,
        `[${variant}] Interleaved Result A -> Question -> Result B must stay unfolded to preserve reading order`,
      );
      assert(
        isElementVisiblyRendered(interleaved.contentHost),
        `[${variant}] Native bubble for interleaved results+question must remain visibly rendered`,
      );
      const interleavedText = interleaved.contentHost.textContent || '';
      const idxA = interleavedText.indexOf('result-A');
      const idxQ = interleavedText.indexOf('Question specifically about result A');
      const idxB = interleavedText.indexOf('result-B');
      assert(
        idxA >= 0 && idxQ > idxA && idxB > idxQ,
        `[${variant}] Interleaved reading order A -> Question -> B must stay intact, got ${JSON.stringify(interleavedText)}`,
      );

      const pureMulti = page.appendUserBubble('', {
        id: 'u_fold_pure_multi',
        paragraphs: [
          '<function_result call_id="8">multi-A</function_result>',
          '<function_result call_id="9">multi-B</function_result>',
        ],
      });
      await waitFor(
        () => pureMulti.userQuery.querySelectorAll('.function-result-container').length === 1,
        2000,
        `[${variant}] Pure multi-result bubble (no interleaved prose) must still fold into 1 card`,
      );

      // 3) Host replaces foldable content with ordinary text -> observer removes stale card and restores visible host text
      if (variant === 'capsule') {
        pLate.textContent = 'Just an ordinary edited message now';
      } else {
        late.contentHost.innerHTML = '<p>Just an ordinary edited message now</p>';
      }
      await waitFor(
        () =>
          late.userQuery.querySelectorAll('.function-result-container').length === 0 &&
          isElementVisiblyRendered(late.contentHost),
        2000,
        `[${variant}] Real observer must remove stale card and restore visible content when host replaces result with ordinary text`,
      );
      const restoredP = late.contentHost.querySelector<HTMLElement>('p');
      assert(
        restoredP !== null &&
          isElementVisiblyRendered(restoredP) &&
          (restoredP.textContent || '').includes('Just an ordinary edited message now'),
        `[${variant}] Restored ordinary text must be visibly readable, got ${JSON.stringify(restoredP?.textContent)}`,
      );
      if (variant === 'capsule') {
        assert(
          pLate.isConnected && pLate.parentElement === late.contentHost,
          '[capsule] Original <p> must remain connected after reverting to ordinary text',
        );
      }

      // 4) Capsule React remount / orphan cleanup inside user-prompt-bubble -> never leaves duplicate or orphan cards
      if (variant === 'capsule') {
        const remountBubble = page.appendUserBubble('<function_result call_id="3">remount-payload</function_result>', {
          id: 'u_fold_remount',
        });
        await waitFor(
          () => remountBubble.bubble.querySelectorAll('.function-result-container').length === 1,
          2000,
          '[capsule] Expected 1 card before React remount of user-prompt-content',
        );

        // React unmounts old user-prompt-content and mounts a brand new user-prompt-content with foldable content
        const replacementHost = document.createElement('div');
        replacementHost.setAttribute('data-testid', 'user-prompt-content');
        const replacementP = document.createElement('p');
        replacementP.setAttribute('dir', 'ltr');
        replacementP.textContent = '<function_result call_id="3">remount-payload</function_result>';
        replacementHost.appendChild(replacementP);
        remountBubble.contentHost.replaceWith(replacementHost);

        await waitFor(
          () =>
            remountBubble.bubble.querySelectorAll('.function-result-container').length === 1 &&
            getComputedStyle(replacementHost).display === 'none',
          2000,
          '[capsule] Remounting user-prompt-content must converge to exactly 1 folded card',
        );
        await sleep(60);
        assert(
          remountBubble.bubble.querySelectorAll('.function-result-container').length === 1,
          `[capsule] Remount must not create duplicate cards, got ${remountBubble.bubble.querySelectorAll('.function-result-container').length}`,
        );
        assert(
          replacementP.isConnected && replacementP.parentElement === replacementHost,
          '[capsule] Remounted React <p> must remain connected inside replacement user-prompt-content',
        );

        // React replaces contentHost with ordinary text node (new element) -> old sibling card must disappear
        const plainHost = document.createElement('div');
        plainHost.setAttribute('data-testid', 'user-prompt-content');
        const plainP = document.createElement('p');
        plainP.textContent = 'Switched to plain message';
        plainHost.appendChild(plainP);
        replacementHost.replaceWith(plainHost);

        await waitFor(
          () => remountBubble.bubble.querySelectorAll('.function-result-container').length === 0,
          2000,
          '[capsule] Replacing folded user-prompt-content with plain content must remove orphaned sibling card',
        );
        assert(
          isElementVisiblyRendered(plainP) &&
            remountBubble.bubble.querySelectorAll('[data-mcp-folded-mount="1"]').length === 0,
          '[capsule] Plain replacement must be visible with zero orphan folded mounts',
        );
      }
    });
  }

const countOccurrences = (haystack: string, needle: string): number => {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
};

  // 8a. Controlled fixture: strict Lexical paste-only editor (ignores direct DOM textContent mutation)
  await runTest('[capsule/strict-lexical-fixture] Chip flush into paste-only Lexical editor preserves draft and submits exact single result', async () => {
    window.__setMockPath('/app/strict-lexical-paste');
    const page = mountCapsulePage({ strictLexicalPasteOnly: true });
    const adapter = setupGeminiAdapter();

    const expectedPayload = '<function_result call_id="7">lexical-payload-ok</function_result>';
    page.setDraft('User intro');
    await adapter.insertText(expectedPayload, {
      source: 'tool-result',
    });

    const sent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(
      sent === true && page.sentMessages.length === 1,
      `[strict-lexical-fixture] Expected submitForm to succeed and send 1 message, got sent=${sent}, ${summarizeRun([], page.sentMessages)}`,
    );
    const msg = page.sentMessages[0];
    const introCount = countOccurrences(msg, 'User intro');
    const resultCount = countOccurrences(msg, expectedPayload);
    const introIdx = msg.indexOf('User intro');
    const resultIdx = msg.indexOf(expectedPayload);
    assert(
      introCount === 1 && resultCount === 1 && introIdx >= 0 && resultIdx > introIdx,
      `[strict-lexical-fixture] Expected exact single ordered draft + complete result (introCount=${introCount}, resultCount=${resultCount}), got ${JSON.stringify(msg)}`,
    );
    assert(
      inputChips.hasPendingChips() === false,
      '[strict-lexical-fixture] Pending chips must be cleared after successful Lexical submit',
    );
  });

  // 8b. Async Lexical flush interrupted by user edit aborts submit (0 sends, edited draft preserved, no cross-call snapshot hijack)
  await runTest('[capsule/strict-lexical-fixture] User edit during async Lexical flush aborts submit and preserves edited draft', async () => {
    window.__setMockPath('/app/strict-lexical-edit-abort');
    const page = mountCapsulePage({ strictLexicalPasteOnly: true, pasteDelayMs: 90 });
    const adapter = setupGeminiAdapter();

    page.setDraft('Draft before');
    await adapter.insertText('<function_result call_id="8">payload-8</function_result>', {
      source: 'tool-result',
    });

    // User edits draft while the async paste is still reconciling, and an unrelated explicit-target insertText runs concurrently
    setTimeout(() => {
      const detached = document.createElement('div');
      void adapter.insertText('concurrent unrelated write', { targetElement: detached });
      page.setDraft('Draft edited by user mid-flush');
    }, 30);

    const sent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    await sleep(160);
    assert(
      sent === false && page.sentMessages.length === 0,
      `[strict-lexical-edit-abort] Expected submitForm to abort with 0 sends, got sent=${sent}, ${summarizeRun([], page.sentMessages)}`,
    );
    const currentDraft = readEditableText(page.editor);
    assert(
      currentDraft.includes('Draft edited by user mid-flush'),
      `[strict-lexical-edit-abort] User edited draft must remain intact, got ${JSON.stringify(currentDraft)}`,
    );
  });

  // 8c. Delayed paste listener that does NOT call preventDefault() lands after capsule flush timeout -> retry must NOT duplicate payload
  await runTest('[capsule/strict-lexical-fixture] Late paste without preventDefault does not duplicate result on retry submit', async () => {
    window.__setMockPath('/app/strict-lexical-late-no-prevent');
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: 560,
      preventDefaultOnPaste: false,
    });
    const adapter = setupGeminiAdapter();

    const expectedPayload = '<function_result call_id="9">late-once-only</function_result>';
    page.setDraft('Keep once');
    await adapter.insertText(expectedPayload, { source: 'tool-result' });

    // First submit times out waiting for the slow paste (560ms > 450ms short-payload capsule reconcile wait) and restores chip
    const firstSent = await adapter.submitForm({ readinessTimeoutMs: 600 });
    assert(
      firstSent === false && page.sentMessages.length === 0,
      `[strict-lexical-late-no-prevent] First submit should time out before late paste lands, got firstSent=${firstSent}, ${summarizeRun([], page.sentMessages)}`,
    );

    // Wait for the late first paste (without preventDefault) to actually land in the editor
    await waitFor(
      () => readEditableText(page.editor).includes(expectedPayload),
      1200,
      '[strict-lexical-late-no-prevent] Expected late first paste to land in editor',
    );

    // Retry submit must detect the already-landed payload and send it ONCE without pasting a second copy
    const secondSent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(
      secondSent === true && page.sentMessages.length === 1,
      `[strict-lexical-late-no-prevent] Retry submit should succeed once, got secondSent=${secondSent}, ${summarizeRun([], page.sentMessages)}`,
    );
    const msg = page.sentMessages[0];
    assert(
      countOccurrences(msg, 'Keep once') === 1 && countOccurrences(msg, expectedPayload) === 1,
      `[strict-lexical-late-no-prevent] Retried message must contain draft and payload exactly ONCE, got ${JSON.stringify(msg)}`,
    );
    assert(
      inputChips.hasPendingChips() === false,
      '[strict-lexical-late-no-prevent] Pending chips must be empty after deduplicated retry submit',
    );
  });

  // 8d. Capsule button mount placement & chip container stays outside horizontal 3-column grid row
  await runTest('[capsule] MCP popover mounts as direct sibling in col-1 flex row and chip container sits above grid row', async () => {
    window.__setMockPath('/app/capsule-layout-anchors');
    const page = mountCapsulePage();
    const adapter = setupGeminiAdapter();

    const insertionPoint = (adapter as any).findButtonInsertionPoint() as { container: Element; insertAfter: Element | null } | null;
    assert(insertionPoint !== null, '[capsule] findButtonInsertionPoint() must succeed');
    assert(
      insertionPoint!.container === page.getExpectedButtonContainer(),
      '[capsule] button container must be col-1 horizontal flex row',
    );
    assert(
      insertionPoint!.insertAfter !== null && insertionPoint!.insertAfter.parentElement === page.getExpectedButtonContainer(),
      '[capsule] insertAfter must be the direct wrapper child of col-1 so the button stays on the same horizontal row',
    );

    const anchors = adapter.getChipAnchors();
    assert(anchors !== null, '[capsule] getChipAnchors() must return valid anchors');
    assert(
      anchors!.input === page.editor,
      '[capsule] chip anchor input must resolve to the Lexical prompt-input editor',
    );
    const containerStyle = getComputedStyle(anchors!.container);
    assert(
      containerStyle.display !== 'grid' && !(containerStyle.display.includes('flex') && containerStyle.flexDirection === 'row'),
      `[capsule] chip container must stack vertically above the 3-column grid, got display=${containerStyle.display}, flexDirection=${containerStyle.flexDirection}`,
    );
  });

  // 8e. Cross-conversation async flush failure must NEVER overwrite or leak into the new conversation's chips
  await runTest('[capsule/strict-lexical-fixture] Failed async flush from conversation A does not overwrite or leak into conversation B chips', async () => {
    window.__setMockPath('/app/chat-cross-a');
    const sentByConversation: Array<{ path: string; text: string }> = [];
    const page = mountCapsulePage({ strictLexicalPasteOnly: true, pasteDelayMs: 120 });
    const adapter = setupGeminiAdapter();

    // Track which conversation path actually receives each sent message
    const origPush = page.sentMessages.push.bind(page.sentMessages);
    page.sentMessages.push = (...items: string[]) => {
      for (const text of items) sentByConversation.push({ path: window.location.pathname, text });
      return origPush(...items);
    };

    const payloadA = '<function_result call_id="10">result-from-chat-A</function_result>';
    const payloadB = '<function_result call_id="11">result-from-chat-B</function_result>';
    page.setDraft('Draft A');
    await adapter.insertText(payloadA, { source: 'tool-result' });

    const submitAPromise = adapter.submitForm({ readinessTimeoutMs: 1200 });

    // Mid-flush: user navigates to conversation B, editor remounts, and conversation B captures its own chip
    await sleep(30);
    history.pushState({}, '', '/app/chat-cross-b');
    page.replaceComposerAndEditor();
    page.setDraft('Draft B');
    await adapter.insertText(payloadB, { source: 'tool-result' });

    const sentA = await submitAPromise;
    assert(sentA === false, `[chat-cross] Conversation A submit must abort on navigation, got sentA=${sentA}`);
    assert(
      sentByConversation.filter(m => m.path === '/app/chat-cross-a').length === 0,
      `[chat-cross] Conversation A must receive 0 messages, got ${JSON.stringify(sentByConversation)}`,
    );

    // Wait past A's old paste delay to make sure nothing stale restores or leaks into B
    await sleep(160);
    const sentB = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(sentB === true, `[chat-cross] Conversation B submit must succeed, got sentB=${sentB}`);

    const bMessages = sentByConversation.filter(m => m.path === '/app/chat-cross-b');
    assert(
      bMessages.length === 1,
      `[chat-cross] Expected 1 message sent to conversation B, got ${JSON.stringify(sentByConversation)}`,
    );
    const msgB = bMessages[0].text;
    assert(
      countOccurrences(msgB, 'Draft B') === 1 &&
        countOccurrences(msgB, payloadB) === 1 &&
        countOccurrences(msgB, payloadA) === 0 &&
        countOccurrences(msgB, 'Draft A') === 0,
      `[chat-cross] Conversation B must receive only Draft B + payloadB once with zero leak from A, got ${JSON.stringify(msgB)}`,
    );
    assert(inputChips.hasPendingChips() === false, '[chat-cross] Pending chips must be empty after B submits');
  });

  // 8f. Immediate retry BEFORE first delayed paste has landed must NOT dispatch a second paste or duplicate result
  await runTest('[capsule/strict-lexical-fixture] Immediate retry while first paste is still in flight dispatches only 1 paste and sends result once', async () => {
    window.__setMockPath('/app/strict-lexical-retry-inflight');
    let pasteDispatches = 0;
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: (attempt) => (attempt === 1 ? 560 : 20),
      preventDefaultOnPaste: false,
      onPasteDispatched: () => {
        pasteDispatches++;
      },
    });
    const adapter = setupGeminiAdapter();

    const expectedPayload = '<function_result call_id="12">inflight-once-only</function_result>';
    page.setDraft('Draft inflight');
    await adapter.insertText(expectedPayload, { source: 'tool-result' });

    // First submit times out at ~450ms while the 560ms paste is STILL in flight (not landed yet)
    const firstSent = await adapter.submitForm({ readinessTimeoutMs: 600 });
    assert(firstSent === false && page.sentMessages.length === 0, `[retry-inflight] First submit must time out, got ${firstSent}`);
    assert(pasteDispatches === 1, `[retry-inflight] Expected exactly 1 paste after first attempt, got ${pasteDispatches}`);
    assert(
      !readEditableText(page.editor).includes(expectedPayload),
      '[retry-inflight] Test invariant: first paste must still be in flight before retry begins',
    );

    // Retry immediately BEFORE the first paste lands -> must wait on first paste, never dispatch a 2nd paste
    const secondSent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(secondSent === true && page.sentMessages.length === 1, `[retry-inflight] Retry submit must succeed once, got ${secondSent}, ${summarizeRun([], page.sentMessages)}`);
    assert(pasteDispatches === 1, `[retry-inflight] Must NEVER dispatch a second paste while first is in flight, got pasteDispatches=${pasteDispatches}`);
    const msg = page.sentMessages[0];
    assert(
      countOccurrences(msg, 'Draft inflight') === 1 && countOccurrences(msg, expectedPayload) === 1,
      `[retry-inflight] Sent message must contain draft and result exactly ONCE, got ${JSON.stringify(msg)}`,
    );
    assert(inputChips.hasPendingChips() === false, '[retry-inflight] Pending chips must be empty after submit');
  });

  // 8g. New chip captured after an unsettled first flush: retry confirms chip1 once and appends only chip2 once
  await runTest('[capsule/strict-lexical-fixture] New chip arriving after timed-out flush appends only the new chip without duplicating the first', async () => {
    window.__setMockPath('/app/strict-lexical-new-chip-after-timeout');
    let pasteDispatches = 0;
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: (attempt) => (attempt === 1 ? 560 : 20),
      preventDefaultOnPaste: false,
      onPasteDispatched: () => {
        pasteDispatches++;
      },
    });
    const adapter = setupGeminiAdapter();

    const payload1 = '<function_result call_id="13">first-chip-result</function_result>';
    const payload2 = '<function_result call_id="14">second-chip-result</function_result>';
    page.setDraft('Draft two chips');
    await adapter.insertText(payload1, { source: 'tool-result' });

    const firstSent = await adapter.submitForm({ readinessTimeoutMs: 600 });
    assert(firstSent === false && page.sentMessages.length === 0, `[new-chip-retry] First submit must time out, got ${firstSent}`);

    // A second tool finishes before retry while chip1's paste is still in flight
    await adapter.insertText(payload2, { source: 'tool-result' });

    // Wait a tiny bit so chip1 lands during retry confirmation, then chip2 writes cleanly after it
    const secondSent = await adapter.submitForm({ readinessTimeoutMs: 1500 });
    assert(secondSent === true && page.sentMessages.length === 1, `[new-chip-retry] Retry with second chip must send once, got ${secondSent}, ${summarizeRun([], page.sentMessages)}`);
    assert(pasteDispatches === 2, `[new-chip-retry] Expected 2 total pastes (1 for chip1 + 1 for chip2), got ${pasteDispatches}`);

    const msg = page.sentMessages[0];
    const idxDraft = msg.indexOf('Draft two chips');
    const idx1 = msg.indexOf(payload1);
    const idx2 = msg.indexOf(payload2);
    assert(
      countOccurrences(msg, 'Draft two chips') === 1 &&
        countOccurrences(msg, payload1) === 1 &&
        countOccurrences(msg, payload2) === 1 &&
        idxDraft >= 0 &&
        idx1 > idxDraft &&
        idx2 > idx1,
      `[new-chip-retry] Expected exact single ordered draft -> chip1 -> chip2, got ${JSON.stringify(msg)}`,
    );
    assert(inputChips.hasPendingChips() === false, '[new-chip-retry] Pending chips must be empty after submit');
  });

  // 8h. Whitespace-only / newline-only user edit during async Lexical flush must still abort submit and preserve user draft
  for (const [editLabel, editedDraft] of [
    ['extra space edit', 'alpha  beta\nline 2'],
    ['newline collapsed to space edit', 'alpha beta line 2'],
  ] as const) {
    await runTest(`[capsule/strict-lexical-fixture] Whitespace edit (${editLabel}) during Lexical flush aborts submit and preserves draft`, async () => {
      window.__setMockPath('/app/strict-lexical-ws-edit');
      const page = mountCapsulePage({ strictLexicalPasteOnly: true, pasteDelayMs: 90 });
      const adapter = setupGeminiAdapter();

      page.setDraft('alpha beta\nline 2');
      await adapter.insertText('<function_result call_id="15">ws-guarded</function_result>', {
        source: 'tool-result',
      });

      setTimeout(() => {
        page.setDraft(editedDraft);
      }, 30);

      const sent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
      await sleep(160);
      assert(
        sent === false && page.sentMessages.length === 0,
        `[ws-edit/${editLabel}] Whitespace edit must abort submit (0 sends), got sent=${sent}, ${summarizeRun([], page.sentMessages)}`,
      );
      const current = readEditableText(page.editor);
      assert(
        current.startsWith(editedDraft),
        `[ws-edit/${editLabel}] User's whitespace-edited draft must be preserved, got ${JSON.stringify(current)}`,
      );
    });
  }

  // 8i. clearGeminiEditorText verifies real host Lexical editor state (true when cleared, false when host reverts)
  await runTest('[capsule/strict-lexical-fixture] clearGeminiEditorText verifies whether host Lexical editor actually cleared', async () => {
    window.__setMockPath('/app/strict-lexical-clear-verify');

    // Positive: host handles beforeinput deleteContentBackward and clears model
    {
      const page = mountCapsulePage({ strictLexicalPasteOnly: true, handleBeforeInputDelete: true });
      page.setDraft('Recovery prompt to clear');
      const cleared = await clearGeminiEditorText(page.editor);
      assert(cleared === true, '[clear-verify] Expected true when Lexical host clears editor');
      assert(readEditableText(page.editor).trim() === '', `[clear-verify] Expected empty editor, got ${JSON.stringify(readEditableText(page.editor))}`);
    }

    // Negative: host ignores/reverts deletion and restores its internal text on reconcile
    {
      const page = mountCapsulePage({ strictLexicalPasteOnly: true, handleBeforeInputDelete: false });
      page.setDraft('Recovery prompt rejected by host');
      const cleared = await clearGeminiEditorText(page.editor);
      assert(cleared === false, '[clear-verify] Expected false when Lexical host reverts deletion');
      assert(
        readEditableText(page.editor).includes('Recovery prompt rejected by host'),
        `[clear-verify] Expected rejected draft to remain visible, got ${JSON.stringify(readEditableText(page.editor))}`,
      );
    }
  });

  // 8j. P1 regression: user edits draft mid-flush (first submit aborts), first paste still lands on edited draft -> retry sends ONCE without re-pasting
  await runTest('[capsule/strict-lexical-fixture] Retry after user-edit abort does not re-paste already-landed result', async () => {
    window.__setMockPath('/app/strict-lexical-retry-after-edit');
    let pasteDispatches = 0;
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: 90,
      onPasteDispatched: () => {
        pasteDispatches++;
      },
    });
    const adapter = setupGeminiAdapter();

    const expectedPayload = '<function_result call_id="16">landed-after-edit-once</function_result>';
    page.setDraft('Draft before');
    await adapter.insertText(expectedPayload, { source: 'tool-result' });

    setTimeout(() => {
      page.setDraft('Draft edited by user');
    }, 30);

    const firstSent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(firstSent === false && page.sentMessages.length === 0, `[retry-after-edit] First submit must abort on user edit, got ${firstSent}`);

    // Wait for the already-dispatched first paste to land on top of the edited draft
    await waitFor(
      () => readEditableText(page.editor).includes(expectedPayload),
      500,
      '[retry-after-edit] Expected first paste to land on top of edited draft',
    );
    assert(pasteDispatches === 1, `[retry-after-edit] Expected 1 paste after first attempt, got ${pasteDispatches}`);

    // User retries submit -> confirm-only path must recognize landed payload and NEVER dispatch a 2nd paste
    const secondSent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(secondSent === true && page.sentMessages.length === 1, `[retry-after-edit] Retry submit must succeed once, got ${secondSent}, ${summarizeRun([], page.sentMessages)}`);
    assert(pasteDispatches === 1, `[retry-after-edit] Retry must NOT dispatch a 2nd paste, got pasteDispatches=${pasteDispatches}`);

    const msg = page.sentMessages[0];
    const editIdx = msg.indexOf('Draft edited by user');
    const resIdx = msg.indexOf(expectedPayload);
    assert(
      countOccurrences(msg, 'Draft edited by user') === 1 &&
        countOccurrences(msg, expectedPayload) === 1 &&
        editIdx >= 0 &&
        resIdx > editIdx,
      `[retry-after-edit] Expected edited draft + single result once, got ${JSON.stringify(msg)}`,
    );
    assert(inputChips.hasPendingChips() === false, '[retry-after-edit] Pending chips must be empty after retry');
  });

  // 8k. P1 regression: retrying > 30s after a timed-out paste landed must still confirm without dispatching a 2nd paste
  await runTest('[capsule/strict-lexical-fixture] Retry more than 30 seconds after delayed paste landed does not duplicate result', async () => {
    window.__setMockPath('/app/strict-lexical-retry-after-30s');
    let pasteDispatches = 0;
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: (attempt) => (attempt === 1 ? 560 : 20),
      preventDefaultOnPaste: false,
      onPasteDispatched: () => {
        pasteDispatches++;
      },
    });
    const adapter = setupGeminiAdapter();

    const expectedPayload = '<function_result call_id="17">landed-over-30s-once</function_result>';
    page.setDraft('Draft after long pause');
    await adapter.insertText(expectedPayload, { source: 'tool-result' });

    const firstSent = await adapter.submitForm({ readinessTimeoutMs: 600 });
    assert(firstSent === false && page.sentMessages.length === 0, `[retry-after-30s] First submit must time out, got ${firstSent}`);

    await waitFor(
      () => readEditableText(page.editor).includes(expectedPayload),
      1200,
      '[retry-after-30s] Expected first delayed paste to land in editor',
    );
    assert(pasteDispatches === 1, `[retry-after-30s] Expected 1 paste before retry, got ${pasteDispatches}`);

    // Simulate > 30 seconds passing before user retries Send
    const realDateNow = Date.now;
    Date.now = () => realDateNow() + 60_000;
    try {
      const secondSent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
      assert(secondSent === true && page.sentMessages.length === 1, `[retry-after-30s] Retry submit must succeed once, got ${secondSent}, ${summarizeRun([], page.sentMessages)}`);
      assert(pasteDispatches === 1, `[retry-after-30s] Retry after >30s must NOT dispatch a 2nd paste, got pasteDispatches=${pasteDispatches}`);

      const msg = page.sentMessages[0];
      assert(
        countOccurrences(msg, 'Draft after long pause') === 1 && countOccurrences(msg, expectedPayload) === 1,
        `[retry-after-30s] Expected draft + single result once, got ${JSON.stringify(msg)}`,
      );
      assert(inputChips.hasPendingChips() === false, '[retry-after-30s] Pending chips must be empty after retry');
    } finally {
      Date.now = realDateNow;
    }
  });

  // 8l. P2 regression: removing a failed chip and adding a fresh independent chip with identical text performs an explicit new write
  await runTest('[capsule/strict-lexical-fixture] Fresh independent batch with identical text after removing failed chip completes a new write once', async () => {
    window.__setMockPath('/app/strict-lexical-removed-readded-same-text');
    let pasteDispatches = 0;
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: 20,
      // Attempt 1 is dropped completely by the host; attempt 2 (the new independent batch) succeeds
      dropPasteAttempt: (attempt) => attempt === 1,
      onPasteDispatched: () => {
        pasteDispatches++;
      },
    });
    const adapter = setupGeminiAdapter();

    const samePayload = '<function_result call_id="18">same-text-fresh-batch</function_result>';
    page.setDraft('Draft fresh batch');
    await adapter.insertText(samePayload, { source: 'tool-result', chipKey: 'batch-1' });

    // Batch 1 fails because host dropped paste #1
    const firstSent = await adapter.submitForm({ readinessTimeoutMs: 600 });
    assert(firstSent === false && page.sentMessages.length === 0, `[fresh-same-text] Batch 1 should fail, got ${firstSent}`);
    assert(pasteDispatches === 1, `[fresh-same-text] Expected 1 paste from Batch 1, got ${pasteDispatches}`);

    // User removes Batch 1 chip and adds a brand-new independent Batch 2 with the exact same text
    const removed = inputChips.removeChipsByKey('batch-1');
    assert(removed === 1 && inputChips.hasPendingChips() === false, `[fresh-same-text] Expected Batch 1 chip removed, removed=${removed}`);

    await adapter.insertText(samePayload, { source: 'tool-result', chipKey: 'batch-2' });
    const secondSent = await adapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(
      secondSent === true && page.sentMessages.length === 1,
      `[fresh-same-text] Fresh independent Batch 2 must execute a new write and send once, got secondSent=${secondSent}, ${summarizeRun([], page.sentMessages)}`,
    );
    assert(pasteDispatches === 2, `[fresh-same-text] Expected 2 total pastes (1 dropped for Batch 1 + 1 new write for Batch 2), got ${pasteDispatches}`);

    const msg = page.sentMessages[0];
    assert(
      countOccurrences(msg, 'Draft fresh batch') === 1 && countOccurrences(msg, samePayload) === 1,
      `[fresh-same-text] Sent message must preserve draft and include single result once, got ${JSON.stringify(msg)}`,
    );
    assert(inputChips.hasPendingChips() === false, '[fresh-same-text] Pending chips must be empty after Batch 2 submits');
  });

  // 8m. Slow 181-line two-chip capsule flush with AutoLink URLs succeeds on first attempt via capsule adaptive timeout
  await runTest('[capsule/strict-lexical-fixture] Slow 181-line two-chip capsule flush with AutoLink URLs succeeds once without retry', async () => {
    window.__setMockPath('/app/strict-lexical-two-chip-slow-autolink');
    let pasteDispatches = 0;
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: 600,
      autoLinkUrls: true,
      onPasteDispatched: () => {
        pasteDispatches++;
      },
    });
    const adapter = setupGeminiAdapter();

    const snapshotRows = Array.from({ length: 27 }, (_, idx) => ({
      index: idx,
      tag: 'button',
      type: 'button',
      label: `Flow Action ${idx}`,
    }));
    const chip1 =
      `<function_result call_id="1">\n` +
      `Title: Google Flow - 12月 14 - 09:39\n` +
      `URL: https://flow.google.com/project/52ad2087-043a-48b1-9355-5333295d898b\n` +
      `Interactive elements: 27\n\n` +
      `${JSON.stringify(snapshotRows, null, 2)}\n` +
      `</function_result>`;
    const chip2 =
      `<function_result call_id="2">\n` +
      `Title: Google Flow - 12月 14 - 09:39\n` +
      `URL: https://flow.google.com/project/52ad2087-043a-48b1-9355-5333295d898b\n` +
      `Truncated: false\n\n` +
      `[Trash](https://flow.google.com/project/52ad2087-043a-48b1-9355-5333295d898b/trash) Google Flow 可能会出错，请注意核查\n` +
      `</function_result>`;

    await adapter.insertText(chip1, { source: 'tool-result' });
    await adapter.insertText(chip2, { source: 'tool-result' });

    const sent = await adapter.submitForm({ readinessTimeoutMs: 1500 });
    assert(
      sent === true && page.sentMessages.length === 1,
      `[two-chip-slow-autolink] Expected first submit to succeed via capsule adaptive wait, got sent=${sent}, ${summarizeRun([], page.sentMessages)}`,
    );
    assert(pasteDispatches === 1, `[two-chip-slow-autolink] Expected exactly 1 paste dispatch, got ${pasteDispatches}`);
    const msg = page.sentMessages[0];
    assert(
      countOccurrences(msg, chip1) === 1 && countOccurrences(msg, chip2) === 1,
      `[two-chip-slow-autolink] Sent message must contain both tool results exactly once, got len=${msg.length}`,
    );
    assert(inputChips.hasPendingChips() === false, '[two-chip-slow-autolink] Pending chips must be empty after submit');
  });

  // 8n. User edit during extended adaptive wait (past old 240ms window) must STILL abort submit and preserve user draft
  await runTest('[capsule/strict-lexical-fixture] User draft edit at 300ms during extended adaptive wait aborts submit and preserves draft', async () => {
    window.__setMockPath('/app/strict-lexical-extended-wait-edit-abort');
    const page = mountCapsulePage({
      strictLexicalPasteOnly: true,
      pasteDelayMs: 650,
    });
    const adapter = setupGeminiAdapter();

    const longBody = Array.from({ length: 160 }, (_, i) => `  "line_${i}": "value_${i}"`).join('\n');
    const chip1 = `<function_result call_id="21">\n${longBody}\n</function_result>`;
    const chip2 = '<function_result call_id="22">\nsecond-result\n</function_result>';
    page.setDraft('Original user draft');
    await adapter.insertText(chip1, { source: 'tool-result' });
    await adapter.insertText(chip2, { source: 'tool-result' });

    setTimeout(() => {
      page.setDraft('Edited after 300ms mid-flush');
    }, 300);

    const sent = await adapter.submitForm({ readinessTimeoutMs: 1500 });
    await sleep(450);
    assert(
      sent === false && page.sentMessages.length === 0,
      `[extended-wait-edit-abort] Expected abort with 0 sends when user edits at 300ms, got sent=${sent}, ${summarizeRun([], page.sentMessages)}`,
    );
    const current = readEditableText(page.editor);
    assert(
      current.includes('Edited after 300ms mid-flush'),
      `[extended-wait-edit-abort] User edited draft must remain intact, got ${JSON.stringify(current.slice(0, 120))}`,
    );
  });

  // 8o. Strict comparison stays strict (NBSP, Tab, ZWJ, NFC mutations are NEVER green-lit) and logs privacy-safe diagnostics
  for (const [label, secretText, mutate, expectedKind] of [
    [
      'NBSP mutation',
      'SECRET_NBSP_MARKER alpha beta',
      (p: string) => p.replace('alpha beta', 'alpha\u00a0beta'),
      'nbsp-only',
    ],
    [
      'Tab mutation',
      'SECRET_TAB_MARKER col1\tcol2',
      (p: string) => p.replace('\t', ' '),
      'tab-only',
    ],
    [
      'ZWJ emoji mutation',
      'SECRET_ZWJ_MARKER \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67',
      (p: string) => p.replace(/\u200D/g, ''),
      'zero-width-only',
    ],
    [
      'NFC normalization mutation',
      'SECRET_NFC_MARKER cafe\u0301',
      (p: string) => p.normalize('NFC'),
      'unicode-nfc-only',
    ],
  ] as const) {
    await runTest(`[capsule/strict-lexical-fixture] Strict verification rejects ${label} and logs privacy-safe diagnostics`, async () => {
      window.__setMockPath('/app/strict-lexical-diag-reject');
      const errorLogs: string[] = [];
      const page = mountCapsulePage({
        strictLexicalPasteOnly: true,
        pasteDelayMs: 20,
        transformPastedText: mutate,
      });
      const adapter = setupGeminiAdapter();
      (adapter as any).context.logger.error = (...args: unknown[]) => {
        errorLogs.push(args.map(a => String(a)).join(' '));
      };

      const draftSecret = 'PRIVATE_USER_DRAFT_TOKEN';
      page.setDraft(draftSecret);
      const payload = `<function_result call_id="30">\n${secretText}\n</function_result>`;
      await adapter.insertText(payload, { source: 'tool-result' });

      const sent = await adapter.submitForm({ readinessTimeoutMs: 600 });
      assert(
        sent === false && page.sentMessages.length === 0,
        `[strict-diag/${label}] Altered payload must NEVER be sent, got sent=${sent}, ${summarizeRun([], page.sentMessages)}`,
      );
      assert(
        errorLogs.length >= 1,
        `[strict-diag/${label}] Expected capsule chip flush failure to log via logger.error`,
      );
      const combinedLogs = errorLogs.join('\n');
      assert(
        combinedLogs.includes('draft-changed-during-lexical-write') &&
          combinedLogs.includes('flushMode=write') &&
          combinedLogs.includes('elapsedMs=') &&
          combinedLogs.includes('timeoutMs=') &&
          combinedLogs.includes('firstDiffOffset=') &&
          combinedLogs.includes(`mismatchKind=${expectedKind}`),
        `[strict-diag/${label}] Missing expected structural diagnostic fields in log: ${combinedLogs}`,
      );
      assert(
        !combinedLogs.includes(secretText) &&
          !combinedLogs.includes('SECRET_') &&
          !combinedLogs.includes(draftSecret) &&
          !combinedLogs.includes('U+'),
        `[strict-diag/${label}] Diagnostic log must NEVER leak draft text, payload text, or raw codepoints: ${combinedLogs}`,
      );
    });
  }

  // 8p-1. Scope guard: adaptive timeout applies ONLY to explicit capsule chip flushes; direct writes stay on 240ms default
  await runTest('[scope-guard] Direct non-chip-flush write on capsule stays on 240ms default while adaptive bounds clamp to 450..1800ms', async () => {
    window.__setMockPath('/app/scope-guard-capsule');
    const capsulePage = mountCapsulePage({ strictLexicalPasteOnly: true, pasteDelayMs: 340 });
    assert(
      isGeminiCapsuleComposer(capsulePage.editor) === true,
      '[scope-guard] Explicit capsule editor with prompt-input + controls must match isGeminiCapsuleComposer',
    );
    assert(
      computeCapsuleChipFlushReconcileTimeoutMs('a\nb\nc') === 450 &&
        computeCapsuleChipFlushReconcileTimeoutMs(Array.from({ length: 600 }, () => '0123456789').join('\n')) === 1800,
      '[scope-guard] Adaptive timeout bounds must be [450ms, 1800ms]',
    );

    // 1) Shared writeGeminiEditorText default remains 240ms and skips failure diagnostics unless opted in
    const directRes = await writeGeminiEditorText({
      targetElement: capsulePage.editor,
      explicitTarget: false,
      text: 'direct-write-not-chip-flush',
    });
    assert(
      directRes.ok === false &&
        directRes.reason === 'lexical-paste-reconcile-timeout' &&
        directRes.diagnostics === undefined,
      `[scope-guard] Shared writeGeminiEditorText default must stay 240ms with diagnostics omitted, got ${JSON.stringify(directRes)}`,
    );

    // Explicitly opting into diagnostics on a fresh editor still preserves the 240ms default when timeoutMs is not overridden
    const diagPage = mountCapsulePage({ strictLexicalPasteOnly: true, dropPasteAttempt: () => true });
    const diagRes = await writeGeminiEditorText({
      targetElement: diagPage.editor,
      explicitTarget: false,
      text: 'direct-write-with-diagnostics',
      collectFailureDiagnostics: true,
    });
    assert(
      diagRes.ok === false &&
        diagRes.reason === 'lexical-paste-reconcile-timeout' &&
        diagRes.diagnostics?.timeoutMs === 240 &&
        diagRes.diagnostics?.mismatchKind === 'unchanged',
      `[scope-guard] Opt-in diagnostics must report timeoutMs=240 without altering default bound, got ${JSON.stringify(diagRes)}`,
    );

    // 2) Direct adapter.insertText() bypassing chip capture (flushMode === null) on a capsule Lexical editor also stays on 240ms default
    const secondaryCapsuleEditor = document.createElement('div');
    secondaryCapsuleEditor.setAttribute('contenteditable', 'true');
    secondaryCapsuleEditor.setAttribute('data-lexical-editor', 'true');
    secondaryCapsuleEditor.setAttribute('data-test-id', 'prompt-input');
    secondaryCapsuleEditor.setAttribute('role', 'textbox');
    secondaryCapsuleEditor.innerHTML = '<p><br></p>';
    secondaryCapsuleEditor.addEventListener('paste', (e: ClipboardEvent) => {
      e.preventDefault();
      const text = e.clipboardData?.getData('text/plain') ?? '';
      setTimeout(() => {
        if (!secondaryCapsuleEditor.isConnected) return;
        secondaryCapsuleEditor.textContent = text;
      }, 340);
    });
    diagPage.getComposerFormOrArea().appendChild(secondaryCapsuleEditor);
    assert(
      isGeminiCapsuleComposer(secondaryCapsuleEditor) === true,
      '[scope-guard] Secondary editor inside capsule form should match isGeminiCapsuleComposer',
    );

    const capsuleAdapter = setupGeminiAdapter();
    const directAdapterOk = await capsuleAdapter.insertText('direct-adapter-write-not-chip-flush', {
      targetElement: secondaryCapsuleEditor,
    });
    assert(
      directAdapterOk === false,
      `[scope-guard] Direct non-chip-flush adapter.insertText must stay on 240ms default and time out at 340ms, got ${directAdapterOk}`,
    );
  });

  // 8p-2. Scope guard: generic Lexical <form> without prompt-input does NOT match isGeminiCapsuleComposer and keeps 240ms default
  await runTest('[scope-guard] Generic Lexical form without prompt-input does not opt into capsule adaptive timeout', async () => {
    window.__setMockPath('/app/scope-guard-generic-lexical');
    const genericForm = document.createElement('form');
    const genericEditor = document.createElement('div');
    genericEditor.setAttribute('contenteditable', 'true');
    genericEditor.setAttribute('data-lexical-editor', 'true');
    genericEditor.setAttribute('role', 'textbox');
    Object.assign(genericEditor.style, { width: '300px', height: '40px', display: 'block' });
    const genericP = document.createElement('p');
    genericP.appendChild(document.createElement('br'));
    genericEditor.appendChild(genericP);
    const genericSend = document.createElement('button');
    genericSend.type = 'submit';
    genericSend.setAttribute('aria-label', 'Send message');
    Object.assign(genericSend.style, { width: '32px', height: '32px', display: 'inline-flex' });
    genericEditor.addEventListener('paste', (e: ClipboardEvent) => {
      e.preventDefault();
      const text = e.clipboardData?.getData('text/plain') ?? '';
      setTimeout(() => {
        if (!genericEditor.isConnected) return;
        genericEditor.textContent = text;
      }, 340);
    });
    genericForm.append(genericEditor, genericSend);
    document.body.innerHTML = '';
    document.body.appendChild(genericForm);

    assert(
      isGeminiCapsuleComposer(genericEditor) === false,
      '[scope-guard] Generic Lexical <form> without prompt-input must NOT match isGeminiCapsuleComposer',
    );
    const genericAdapter = setupGeminiAdapter();
    await genericAdapter.insertText('<function_result call_id="31">generic-lexical</function_result>', {
      source: 'tool-result',
    });
    const genericSent = await genericAdapter.submitForm({ readinessTimeoutMs: 600 });
    assert(
      genericSent === false,
      `[scope-guard] Non-capsule Lexical <form> chip flush must stay on 240ms default and time out at 340ms, got ${genericSent}`,
    );
  });

  // 8p-3. Scope guard: legacy Gemini Quill page remains completely unchanged
  await runTest('[scope-guard] Legacy Gemini Quill multi-chip flush remains unchanged and excluded from capsule timeout', async () => {
    window.__setMockPath('/app/scope-guard-legacy-quill');
    const legacyPage = mountLegacyPage();
    assert(
      isGeminiCapsuleComposer(legacyPage.editor) === false,
      '[scope-guard] Legacy Gemini Quill editor must NOT match isGeminiCapsuleComposer',
    );
    const legacyAdapter = setupGeminiAdapter();
    legacyPage.setDraft('Legacy draft');
    const legacyChip1 = '<function_result call_id="32">legacy-result-1</function_result>';
    const legacyChip2 = '<function_result call_id="33">legacy-result-2</function_result>';
    await legacyAdapter.insertText(legacyChip1, { source: 'tool-result' });
    await legacyAdapter.insertText(legacyChip2, { source: 'tool-result' });
    const legacySent = await legacyAdapter.submitForm({ readinessTimeoutMs: 1200 });
    assert(
      legacySent === true && legacyPage.sentMessages.length === 1,
      `[scope-guard] Legacy Gemini multi-chip flush must remain unchanged, got legacySent=${legacySent}, ${summarizeRun([], legacyPage.sentMessages)}`,
    );
    const legacyMsg = legacyPage.sentMessages[0];
    assert(
      countOccurrences(legacyMsg, 'Legacy draft') === 1 &&
        countOccurrences(legacyMsg, legacyChip1) === 1 &&
        countOccurrences(legacyMsg, legacyChip2) === 1,
      `[scope-guard] Legacy sent message must include draft and both results once, got ${JSON.stringify(legacyMsg)}`,
    );
  });

  // 9. Gemini shorthand recovery + recovery service recognize legacy & capsule user-query / model-response turns
  for (const variant of variants) {
    await runTest(`[${variant}] Shorthand recovery recognizes model response and enforces subsequent user-query guard`, async () => {
      window.__setMockPath(`/app/shorthand-recovery-${variant}`);
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();
      initializeGeminiShorthandRecovery();
      instructionsState.instructions =
        "[SuperAssistant tools — provided by the user's browser extension]\n<system>You have real tools via MCP SuperAssistant.</system>";
      (window as any).__mcpToolEnablement = ['webcodex.list_projects', 'webcodex.read_files'];

      // User sent turn 1, then extension sent a trusted tool result
      page.triggerUserSendViaButton('Inspect workspace');
      page.appendUserBubble('Inspect workspace', { id: 'u_sr_1' });
      markGeminiToolResultSent({});
      page.appendUserBubble('<function_result call_id="1">ok</function_result>', { id: 'u_sr_res_1' });

      // Model responds with a shorthand-only JSON block inside code-block (with language label & copy button chrome on capsule)
      const shortReply = page.appendShorthandModelResponse({
        turnId: 'm_sr_1',
        toolName: 'webcodex.list_projects',
        args: {},
      });

      assert(
        isGeminiShorthandOnlyResponse(shortReply.modelResponse, shortReply.pre) === true,
        `[${variant}] Shorthand-only response with code-block chrome must be detected`,
      );

      scanGeminiShorthandRecovery(shortReply.pre);

      await waitFor(
        () => page.sentMessages.length === 2,
        4000,
        `[${variant}] Automatic shorthand recovery should send full-instructions reminder once: ${summarizeRun([], page.sentMessages)}`,
      );
      assert(
        page.sentMessages[1].includes('[SuperAssistant tools'),
        `[${variant}] Recovery message must include full SuperAssistant instructions, got ${JSON.stringify(page.sentMessages[1])}`,
      );

      // Negative control: a newer shorthand reply followed by a later user-query must NOT trigger recovery or show hint
      resetGeminiShorthandRecoveryForTests();
      resetGeminiRecoveryBudgetForTests();
      markGeminiToolResultSent({});
      page.appendUserBubble('<function_result call_id="2">ok2</function_result>', { id: 'u_sr_res_2' });
      const olderShort = page.appendShorthandModelResponse({
        turnId: 'm_sr_2',
        toolName: 'webcodex.list_projects',
        args: {},
      });
      // User already moved on to another turn
      page.appendUserBubble('Never mind, do something else', { id: 'u_sr_followup' });
      scanGeminiShorthandRecovery(olderShort.pre);
      await sleep(300);

      assert(
        olderShort.modelResponse.querySelector(`[${SHORTHAND_HINT_ATTR}]`) === null,
        `[${variant}] Shorthand reply followed by a newer user-query must NOT render recovery hint`,
      );
      assert(
        page.sentMessages.length === 2,
        `[${variant}] Shorthand reply followed by a newer user-query must NOT auto-send recovery, got sent=${page.sentMessages.length}`,
      );
    });

    await runTest(`[${variant}] Case 5: host peak-load notice card outside body container does not block auto-recovery, while body prose still blocks`, async () => {
      window.__setMockPath(`/app/shorthand-case5-notice-${variant}`);
      const page = mountVariant(variant);
      setupGeminiAdapter();
      initializeGeminiTurnGate();
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();
      initializeGeminiShorthandRecovery();
      instructionsState.instructions =
        "[SuperAssistant tools — provided by the user's browser extension]\n<system>You have real tools via MCP SuperAssistant.</system>";
      (window as any).__mcpToolEnablement = ['webcodex.list_projects', 'webcodex.read_files'];

      page.triggerUserSendViaButton('Inspect workspace');
      page.appendUserBubble('Inspect workspace', { id: 'u_case5_0' });
      markGeminiToolResultSent({});
      page.appendUserBubble('<function_result call_id="1">ok</function_result>', { id: 'u_case5_1' });

      const shortReply = page.appendShorthandModelResponse({
        turnId: 'm_case5_1',
        toolName: 'webcodex.list_projects',
        args: {},
      });
      // Append a peak-load notice card inside modelResponse outside message-content / [data-model-response-turn-id].
      // For capsule, intentionally omit role/notice/banner markers to prove [data-model-response-turn-id] scoping works orthogonally.
      const notice = document.createElement('div');
      if (variant !== 'capsule') {
        notice.setAttribute('role', 'status');
        notice.className = 'peak-load-notice-banner';
      }
      notice.textContent = 'Neon目前处于用量高峰期';
      shortReply.modelResponse.appendChild(notice);

      assert(
        isGeminiShorthandOnlyResponse(shortReply.modelResponse, shortReply.pre) === true,
        `[${variant}] Peak-load notice card must not block shorthand-only detection`,
      );
      scanGeminiShorthandRecovery(shortReply.pre);
      await waitFor(
        () => page.sentMessages.length === 2,
        4000,
        `[${variant}] Auto-recovery must succeed despite peak-load notice card`,
      );

      // Control: body prose inside the body container must still block auto-recovery
      const prose = document.createElement('p');
      prose.textContent = 'Explanation text inside body';
      const codeBlockHost = shortReply.pre.closest('code-block, .code-block, [data-testid="code-block"]') ?? shortReply.pre; codeBlockHost.parentElement?.insertBefore(prose, codeBlockHost);
      assert(
        isGeminiShorthandOnlyResponse(shortReply.modelResponse, shortReply.pre) === false,
        `[${variant}] Body prose must still block shorthand-only detection`,
      );
    });

    if (variant === 'capsule') {
      await runTest(`[${variant}] Hallucinated tool in active enabled namespace ({tool, call_id, args}) recovers once with 0 fabricated RPC`, async () => {
        resetGeminiShorthandRecoveryForTests();
        resetGeminiRecoveryBudgetForTests();
        resetGeminiTurnGateForTests();
        window.__setMockPath('/app/shorthand-enabled-ns-hallucinated-capsule');
        const page = mountVariant('capsule');
        setupGeminiAdapter();
        useToolStore.setState(state => ({
          ...state,
          availableTools: [
            { name: 'webcodex.read_files', description: 'Read files', schema: '{}' },
            { name: 'webcodex.edit_project_files', description: 'Edit files', schema: '{}' },
          ] as any,
          enabledTools: new Set(['webcodex.read_files', 'webcodex.edit_project_files']),
          catalogListVerified: true,
          enablementLoadedOk: true,
          isRefreshingCatalog: false,
          isLoadingEnablement: false,
        }));
        useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
        initializeGeminiTurnGate();
        await automationService.initialize();
        await automationService.updateAutomationStateOnWindow();
        initializeGeminiShorthandRecovery();
        instructionsState.instructions =
          "[SuperAssistant tools — provided by the user's browser extension]\n<system>You have real tools via MCP SuperAssistant.</system>";

        const rpcCalls: string[] = [];
        (window as any).mcpClient = {
          isReady: () => true,
          callTool: async (name: string) => {
            rpcCalls.push(name);
            return 'ok';
          },
        };

        page.triggerUserSendViaButton('Inspect turn gate');
        page.appendUserBubble('Inspect turn gate', { id: 'u_ns_0' });
        markGeminiToolResultSent({});
        page.appendUserBubble('<function_result call_id="1">ok</function_result>', { id: 'u_ns_1' });

        const reply = page.appendShorthandModelResponse({
          turnId: 'm_ns_1',
          toolName: 'webcodex.read_project_files',
          args: { project: '~p14', reads: [{ path: 'geminiTurnGate.ts' }] },
        });
        reply.pre.textContent = JSON.stringify({
          tool: 'webcodex.read_project_files',
          call_id: '1',
          args: { project: '~p14', reads: [{ path: 'geminiTurnGate.ts' }] },
        });

        assert(
          isGeminiShorthandOnlyResponse(reply.modelResponse, reply.pre) === true,
          '[capsule] Hallucinated tool inside active enabled namespace must qualify for recovery',
        );
        scanGeminiShorthandRecovery(reply.pre);
        await waitFor(
          () => page.sentMessages.length === 2,
          4000,
          '[capsule] Auto-recovery must send instructions once for hallucinated tool in enabled namespace',
        );
        await sleep(400);
        assert(page.sentMessages.length === 2, `[capsule] Expected 1 recovery send, got ${page.sentMessages.length - 1}`);
        assert(rpcCalls.length === 0, `[capsule] Fabricated tool must never execute RPC, got ${JSON.stringify(rpcCalls)}`);
      });

      await runTest(`[${variant}] Option 1: prose + pure malformed_protocol (unescaped quotes) auto-recovers once with 0 RPC while keeping isGeminiShorthandOnlyResponse=false`, async () => {
        resetGeminiShorthandRecoveryForTests();
        resetGeminiRecoveryBudgetForTests();
        resetGeminiTurnGateForTests();
        window.__setMockPath('/app/option1-prose-malformed-capsule');
        const page = mountVariant('capsule');
        setupGeminiAdapter();
        useToolStore.setState(state => ({
          ...state,
          availableTools: [
            { name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' },
          ] as any,
          enabledTools: new Set(['webcodex.run_shell']),
          catalogListVerified: true,
          enablementLoadedOk: true,
          isRefreshingCatalog: false,
          isLoadingEnablement: false,
        }));
        useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
        initializeGeminiTurnGate();
        await automationService.initialize();
        await automationService.updateAutomationStateOnWindow();
        initializeGeminiShorthandRecovery();
        instructionsState.instructions =
          "[SuperAssistant tools — provided by the user's browser extension]\n<system>You have real tools via MCP SuperAssistant.</system>";

        const rpcCalls: string[] = [];
        (window as any).mcpClient = {
          isReady: () => true,
          callTool: async (name: string) => {
            rpcCalls.push(name);
            return 'ok';
          },
        };

        page.triggerUserSendViaButton('Run shell command');
        page.appendUserBubble('Run shell command', { id: 'u_opt1_0' });
        markGeminiToolResultSent({});
        page.appendUserBubble('<function_result call_id="1">ok</function_result>', { id: 'u_opt1_1' });

        const reply = page.appendShorthandModelResponse({
          turnId: 'm_opt1_1',
          toolName: 'webcodex.run_shell',
          args: {},
        });
        reply.pre.textContent = [
          '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
          '{"type": "parameter", "key": "command", "value": "echo "ok" ... "取消" ..."}',
          '{"type": "function_call_end", "call_id": 2}',
        ].join('\n');
        const prose = document.createElement('p');
        prose.textContent = '已完成前置检查，接下来执行脚本更新状态。';
        const codeBlockHost = reply.pre.closest('code-block, .code-block, [data-testid="code-block"]') ?? reply.pre;
        codeBlockHost.parentElement?.insertBefore(prose, codeBlockHost);

        assert(
          isGeminiShorthandOnlyResponse(reply.modelResponse, reply.pre) === false,
          '[capsule] Exported isGeminiShorthandOnlyResponse must stay false when body prose is present',
        );
        scanGeminiShorthandRecovery(reply.pre);
        await waitFor(
          () => page.sentMessages.length === 2,
          4000,
          '[capsule] Option 1 must auto-recover once for prose + pure malformed_protocol',
        );
        await sleep(300);
        assert(page.sentMessages.length === 2, `[capsule] Expected 1 recovery send, got ${page.sentMessages.length - 1}`);
        assert(rpcCalls.length === 0, `[capsule] Malformed call must execute 0 RPC, got ${JSON.stringify(rpcCalls)}`);
      });
    }
  }

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
