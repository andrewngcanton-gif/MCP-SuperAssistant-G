// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * DOM integration test suite for Gemini Business / Enterprise (enterprise.gemini.google.com).
 * Covers Issue #21: Light DOM Angular skeleton, composer controls, non-destructive user bubble
 * folding, turn root container recognition, exact CID/session routing, and shorthand recovery.
 */

import { GeminiAdapter } from '@src/plugins/adapters/gemini.adapter';
import { SidebarManager } from '@src/components/sidebar/SidebarManager';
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
import { useAdapterStore } from '@src/stores/adapter.store';
import { instructionsState } from '@src/components/sidebar/Instructions/instructionsState';
import {
  renderedFunctionBlocks,
  performanceCleanup,
} from '@src/render_prescript/src/renderer/functionBlock';
import {
  FOLDED_MOUNT_ATTR,
  renderedFunctionResults,
} from '@src/render_prescript/src/renderer/functionResult';
import {
  getGeminiConversationScopeKey,
  initializeGeminiTurnGate,
  isGeminiConcreteChatPath,
  isGeminiEnterpriseChatPath,
  isGeminiEnterpriseConcreteChatPath,
  isGeminiEnterpriseNewChatPath,
  isGeminiNewChatPath,
  isGeminiResponseHistorical,
  isGeminiTurnDeferred,
  notifyGeminiRegeneration,
  resetGeminiTurnGateForTests,
} from '@src/render_prescript/src/provenance/geminiTurnGate';
import {
  findUsableGeminiSendControl,
  findVisibleGeminiStopControl,
  looksLikeGeminiSendControl,
  readEditableText,
  resolveGeminiComposerRoot,
} from '@src/render_prescript/src/provenance/geminiControls';
import { writeGeminiEditorText } from '@src/render_prescript/src/provenance/geminiEditor';
import {
  isGeminiShorthandOnlyResponse,
  resetGeminiShorthandRecoveryForTests,
} from '@src/render_prescript/src/recovery/geminiShorthandRecovery';
import {
  cleanupGeminiShorthandRecovery,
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

interface EnterprisePage {
  appRoot: HTMLElement;
  sidebar: HTMLElement;
  transcriptInner: HTMLElement;
  inputArea: HTMLElement;
  composer: HTMLElement;
  composerInput: HTMLElement;
  editor: HTMLElement;
  leftActionsRow: HTMLElement;
  addButton: HTMLButtonElement;
  modelButton: HTMLButtonElement;
  sendButton: HTMLButtonElement;
  stopButton: HTMLButtonElement;
  sentMessages: string[];
  setDraft: (text: string) => void;
  setGenerating: (generating: boolean) => void;
  triggerUserSend: (text: string) => void;
  appendUserTurn: (options: {
    rowKey: string;
    turnId: string;
    text: string;
    withPreCode?: string;
  }) => {
    turn: HTMLElement;
    userQuery: HTMLElement;
    bubble: HTMLElement;
    actionBar: HTMLElement;
  };
  appendAgentTurn: (options: {
    rowKey: string;
    turnId: string;
    preText?: string;
    proseText?: string;
    thinkingText?: string;
    thinkingCode?: string;
    footerText?: string;
  }) => {
    turn: HTMLElement;
    markdown: HTMLElement;
    pre: HTMLPreElement | null;
    regenButton: HTMLButtonElement;
  };
}

function mountEnterprisePage(): EnterprisePage {
  document.body.innerHTML = '';

  const appRoot = document.createElement('app-root');
  const sidebar = document.createElement('app-sidebar');
  const sidebarBtn = document.createElement('button');
  sidebarBtn.type = 'button';
  sidebarBtn.setAttribute('aria-label', 'Send feedback');
  sidebarBtn.innerHTML = '<mat-icon>arrow_upward</mat-icon>';
  Object.assign(sidebarBtn.style, { width: '32px', height: '32px', display: 'inline-flex' });
  sidebar.appendChild(sidebarBtn);
  appRoot.appendChild(sidebar);

  const main = document.createElement('main');
  const chatPage = document.createElement('app-chat-page');
  const transcript = document.createElement('app-chat-transcript');
  const transcriptInner = document.createElement('div');
  transcript.appendChild(transcriptInner);
  chatPage.appendChild(transcript);

  const inputArea = document.createElement('app-chat-input-area');
  Object.assign(inputArea.style, { display: 'block', width: '640px' });

  const composer = document.createElement('app-composer');
  Object.assign(composer.style, { display: 'block', width: '640px' });

  const composerInput = document.createElement('app-composer-input');
  Object.assign(composerInput.style, { display: 'block', width: '100%' });
  const wrap1 = document.createElement('div');
  const wrap2 = document.createElement('div');
  const editor = document.createElement('div');
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('contenteditable', 'true');
  Object.assign(editor.style, { display: 'block', width: '600px', minHeight: '36px' });
  wrap2.appendChild(editor);
  wrap1.appendChild(wrap2);
  composerInput.appendChild(wrap1);

  const footerBar = document.createElement('div');
  Object.assign(footerBar.style, { display: 'flex', justifyContent: 'space-between', alignItems: 'center' });

  const leftActionsRow = document.createElement('div');
  Object.assign(leftActionsRow.style, { display: 'flex', alignItems: 'center', gap: '4px' });
  const addButton = document.createElement('button');
  addButton.type = 'button';
  addButton.setAttribute('aria-haspopup', 'menu');
  addButton.innerHTML = '<mat-icon>add_2</mat-icon>';
  Object.assign(addButton.style, { width: '32px', height: '32px', display: 'inline-flex' });
  leftActionsRow.appendChild(addButton);

  const rightActionsRow = document.createElement('div');
  Object.assign(rightActionsRow.style, { display: 'flex', alignItems: 'center', gap: '4px' });
  const modelButton = document.createElement('button');
  modelButton.type = 'button';
  modelButton.setAttribute('aria-haspopup', 'menu');
  modelButton.innerHTML = '<span>Gemini 2.5 Pro</span><mat-icon>keyboard_arrow_down</mat-icon>';
  Object.assign(modelButton.style, { width: '120px', height: '32px', display: 'inline-flex' });

  const sendButton = document.createElement('button');
  sendButton.type = 'button';
  sendButton.setAttribute('aria-disabled', 'true');
  sendButton.innerHTML = '<mat-icon>arrow_upward</mat-icon>';
  Object.assign(sendButton.style, { width: '32px', height: '32px', display: 'inline-flex' });

  const stopButton = document.createElement('button');
  stopButton.type = 'button';
  stopButton.setAttribute('aria-label', 'Stop response');
  stopButton.innerHTML = '<mat-icon>stop</mat-icon>';
  Object.assign(stopButton.style, { width: '32px', height: '32px', display: 'none' });

  rightActionsRow.append(modelButton, sendButton, stopButton);
  footerBar.append(leftActionsRow, rightActionsRow);

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.style.display = 'none';

  composer.append(composerInput, footerBar, fileInput);
  inputArea.appendChild(composer);
  chatPage.appendChild(inputArea);
  main.appendChild(chatPage);
  appRoot.appendChild(main);
  document.body.appendChild(appRoot);

  const sentMessages: string[] = [];
  let generating = false;

  const syncControls = () => {
    if (generating) {
      stopButton.style.display = 'inline-flex';
      sendButton.style.display = 'none';
      sendButton.setAttribute('aria-disabled', 'true');
    } else {
      stopButton.style.display = 'none';
      sendButton.style.display = 'inline-flex';
      if (readEditableText(editor).trim().length > 0) {
        sendButton.removeAttribute('aria-disabled');
      } else {
        sendButton.setAttribute('aria-disabled', 'true');
      }
    }
  };

  editor.addEventListener('input', syncControls);
  sendButton.addEventListener('click', () => {
    if (generating || sendButton.getAttribute('aria-disabled') === 'true') return;
    const text = readEditableText(editor);
    if (!text.trim()) return;
    sentMessages.push(text);
    editor.textContent = '';
    syncControls();
  });

  const setDraft = (text: string) => {
    editor.textContent = text;
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  };

  const setGenerating = (next: boolean) => {
    generating = next;
    syncControls();
  };

  const triggerUserSend = (text: string) => {
    setDraft(text);
    clickTrusted(sendButton);
  };

  const appendUserTurn: EnterprisePage['appendUserTurn'] = ({ rowKey, turnId, text, withPreCode }) => {
    const turn = document.createElement('app-chat-turns-user');
    turn.setAttribute('data-user-msg', '');
    turn.setAttribute('data-row-key', rowKey);
    turn.setAttribute('data-turn-id', turnId);
    const heading = document.createElement('h3');
    heading.textContent = 'You said';
    const userQuery = document.createElement('ai-element-user-query');
    const bubble = document.createElement('ai-element-user-query-bubble');
    if (withPreCode !== undefined) {
      const p = document.createElement('p');
      p.textContent = text;
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = withPreCode;
      pre.appendChild(code);
      bubble.append(p, pre);
    } else {
      bubble.textContent = text;
    }
    const actionBar = document.createElement('ai-element-action-bar');
    actionBar.setAttribute('role', 'toolbar');
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = 'Copy';
    actionBar.appendChild(copyBtn);

    userQuery.append(bubble, actionBar);
    turn.append(heading, userQuery);
    transcriptInner.appendChild(turn);
    return { turn, userQuery, bubble, actionBar };
  };

  const appendAgentTurn: EnterprisePage['appendAgentTurn'] = ({
    rowKey,
    turnId,
    preText,
    proseText,
    thinkingText,
    thinkingCode,
    footerText,
  }) => {
    const turn = document.createElement('app-chat-turns-agent');
    turn.setAttribute('data-row-key', rowKey);
    turn.setAttribute('data-turn-id', turnId);
    turn.setAttribute('data-hveid', 'CAYQAA');
    const heading = document.createElement('h3');
    heading.textContent = 'Gemini said';
    const body = document.createElement('div');

    if (thinkingText || thinkingCode) {
      const timeline = document.createElement('app-thinking-timeline');
      const thoughtP = document.createElement('p');
      thoughtP.textContent = thinkingText || '';
      timeline.appendChild(thoughtP);
      if (thinkingCode) {
        const c = document.createElement('code');
        c.textContent = thinkingCode;
        timeline.appendChild(c);
      }
      body.appendChild(timeline);
    }

    const markdown = document.createElement('ai-element-markdown');
    if (proseText) {
      const p = document.createElement('p');
      p.textContent = proseText;
      markdown.appendChild(p);
    }
    let pre: HTMLPreElement | null = null;
    if (preText !== undefined) {
      pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = preText;
      pre.appendChild(code);
      markdown.appendChild(pre);
    }
    body.appendChild(markdown);

    const footer = document.createElement('app-chat-turns-response-footer');
    if (footerText) {
      const span = document.createElement('span');
      span.textContent = footerText;
      footer.appendChild(span);
    }
    const actionBar = document.createElement('ai-element-action-bar');
    actionBar.setAttribute('role', 'toolbar');
    const regenButton = document.createElement('button');
    regenButton.type = 'button';
    regenButton.setAttribute('aria-label', 'Regenerate response');
    regenButton.textContent = 'Regenerate';
    actionBar.appendChild(regenButton);
    footer.appendChild(actionBar);
    body.appendChild(footer);

    turn.append(heading, body);
    transcriptInner.appendChild(turn);
    return { turn, markdown, pre, regenButton };
  };

  return {
    appRoot,
    sidebar,
    transcriptInner,
    inputArea,
    composer,
    composerInput,
    editor,
    leftActionsRow,
    addButton,
    modelButton,
    sendButton,
    stopButton,
    sentMessages,
    setDraft,
    setGenerating,
    triggerUserSend,
    appendUserTurn,
    appendAgentTurn,
  };
}

function setupGeminiAdapter(
  prefs?: Partial<{ autoExecute: boolean; autoInsert: boolean; autoSubmit: boolean }>,
): GeminiAdapter {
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
  const activeAdapterEntry = {
    plugin: adapter,
    instance: adapter,
    status: 'active' as const,
  };
  useAdapterStore.setState(state => ({
    ...state,
    activeAdapterName: adapter.name,
    lastAdapterError: null,
    getActiveAdapter: () => activeAdapterEntry,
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
  window.__setMockHost('enterprise.gemini.google.com');
  window.__setMockPath('/cid/ws1/sessions/1001');
  syncGeminiRendererConfig();

  // 1. Button insertion next to add_2, never model switcher, dedup & self-heal on host removal
  await runTest('1. Button mounts next to add_2 (isCapsule), avoids model switcher, prevents duplicates, and self-heals', async () => {
    window.__setMockPath('/cid/ws1/sessions/1001');
    const page = mountEnterprisePage();
    const adapter = setupGeminiAdapter();

    const point = (adapter as any).findButtonInsertionPoint() as {
      container: Element;
      insertAfter: Element | null;
      isCapsule?: boolean;
    } | null;
    assert(point !== null, 'findButtonInsertionPoint returned null on Enterprise DOM');
    assert(point!.container === page.leftActionsRow, 'Expected insertion container to be add_2 parent flex row');
    assert(point!.insertAfter === page.addButton, 'Expected insertAfter to be add_2 button');
    assert(point!.insertAfter !== page.modelButton, 'Must never attach next to model switcher button');
    assert(point!.isCapsule === true, 'Expected isCapsule: true styling for Enterprise composer');

    // Inject, verify dedup, and verify self-heal after host removes the node
    (adapter as any).setupDOMObservers();
    (adapter as any).injectMCPPopover(point!);
    (adapter as any).injectMCPPopover(point!);
    const containers = document.querySelectorAll('#mcp-popover-container');
    assert(containers.length === 1, `Expected 1 popover container, got ${containers.length}`);
    assert(
      containers[0].previousElementSibling === page.addButton,
      'Injected MCP button must be placed immediately after add_2 button',
    );
    assert(
      containers[0].getAttribute('data-mcp-gemini-capsule') === 'true',
      'Injected MCP container must carry capsule styling attribute',
    );

    // Simulate host removing the injected button container
    containers[0].remove();
    assert(document.getElementById('mcp-popover-container') === null, 'Popover container should be removed');

    await waitFor(
      () => {
        const reinjected = document.getElementById('mcp-popover-container');
        return Boolean(reinjected && reinjected.previousElementSibling === page.addButton);
      },
      3000,
      'MCP button did not self-heal next to add_2 after host removal',
    );
    // Container-level exclusion: when add_2 is temporarily absent, SVG menu triggers inside
    // <app-composer-model-menu> / <app-composer-environments-menu> must never be selected.
    page.addButton.style.display = 'none';
    const modelMenu = document.createElement('app-composer-model-menu');
    const svgModelBtn = document.createElement('button');
    svgModelBtn.type = 'button';
    svgModelBtn.setAttribute('aria-haspopup', 'menu');
    svgModelBtn.innerHTML = '<svg viewBox="0 0 24 24"></svg>';
    Object.assign(svgModelBtn.style, { width: '32px', height: '32px', display: 'inline-flex' });
    modelMenu.appendChild(svgModelBtn);
    const envMenu = document.createElement('app-composer-environments-menu');
    const svgEnvBtn = document.createElement('button');
    svgEnvBtn.type = 'button';
    svgEnvBtn.setAttribute('aria-haspopup', 'menu');
    svgEnvBtn.innerHTML = '<svg viewBox="0 0 24 24"></svg>';
    Object.assign(svgEnvBtn.style, { width: '32px', height: '32px', display: 'inline-flex' });
    envMenu.appendChild(svgEnvBtn);
    page.composer.append(modelMenu, envMenu);
    assert(
      (adapter as any).findButtonInsertionPoint() === null,
      'Must return null instead of attaching to app-composer-model-menu or app-composer-environments-menu',
    );

    await adapter.cleanup();
  });

  // 2. Composer root, non-composer isolation, and send unlock after editor write
  await runTest('2. Composer root resolves to app-composer, chrome/dialogs do not interfere, and editor write unlocks arrow_upward send', async () => {
    window.__setMockPath('/cid/ws1/sessions/1002');
    const page = mountEnterprisePage();
    const adapter = setupGeminiAdapter();

    const dialog = document.createElement('app-confirm-dialog');
    const dialogSend = document.createElement('button');
    dialogSend.type = 'button';
    dialogSend.setAttribute('aria-label', 'Send');
    dialogSend.innerHTML = '<mat-icon>arrow_upward</mat-icon>';
    Object.assign(dialogSend.style, { width: '32px', height: '32px', display: 'inline-flex' });
    dialog.appendChild(dialogSend);
    document.body.appendChild(dialog);

    const root = resolveGeminiComposerRoot(page.editor);
    assert(root === page.composer, `Expected composer root to be <app-composer>, got <${root.tagName.toLowerCase()}>`);
    assert(!looksLikeGeminiSendControl(page.addButton, { insideComposer: true }), 'add_2 must not look like send');
    assert(!looksLikeGeminiSendControl(page.modelButton, { insideComposer: true }), 'model switcher must not look like send');
    assert(!looksLikeGeminiSendControl(dialogSend), 'app-confirm-dialog button must not look like send');
    const sidebarBtn = page.sidebar.querySelector('button')!;
    assert(!looksLikeGeminiSendControl(sidebarBtn), 'app-sidebar button must not look like send');

    // Empty draft: arrow_upward has aria-disabled="true" -> not usable
    assert(findUsableGeminiSendControl(page.composer) === null, 'Disabled arrow_upward must be skipped while empty');

    // Write text into editor -> unlocks arrow_upward -> submitForm clicks exactly once
    const writeRes = await writeGeminiEditorText({
      targetElement: page.editor,
      explicitTarget: false,
      text: 'Hello Enterprise',
    });
    assert(writeRes.ok === true, 'writeGeminiEditorText should succeed on app-composer-input textbox');
    assert(page.sendButton.getAttribute('aria-disabled') === null, 'Editor input should unlock arrow_upward');
    assert(findUsableGeminiSendControl(page.composer) === page.sendButton, 'Unlocked arrow_upward should be usable send control');

    const submitted = await adapter.submitForm();
    assert(submitted === true, 'submitForm should succeed once arrow_upward is enabled');
    assert(page.sentMessages.length === 1, `Expected 1 sent message, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('Hello Enterprise'), 'Sent message should contain inserted text');
  });

  // 3. Deferred submit while Stop button is visible
  await runTest('3. Submit waits while Stop button is visible and fires once after Stop clears', async () => {
    window.__setMockPath('/cid/ws1/sessions/1003');
    const page = mountEnterprisePage();
    const adapter = setupGeminiAdapter();

    page.setDraft('Deferred payload');
    page.setGenerating(true);
    assert(findVisibleGeminiStopControl(page.composer) === page.stopButton, 'Stop button must be detected');

    const submitPromise = adapter.submitForm();
    await sleep(300);
    assert(page.sentMessages.length === 0, 'Must not send while Stop button is visible');

    page.setGenerating(false);
    const submitted = await submitPromise;
    assert(submitted === true, 'submitForm should resolve true after Stop clears');
    assert(page.sentMessages.length === 1, `Expected 1 sent message after Stop clears, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('Deferred payload'), 'Deferred payload should be submitted');
  });

  // 4. Chip bar mounts vertically above composer input, not squeezed inline
  await runTest('4. Chip bar mounts vertically inside app-composer above app-composer-input', async () => {
    window.__setMockPath('/cid/ws1/sessions/1004');
    const page = mountEnterprisePage();
    const adapter = setupGeminiAdapter();

    const anchors = adapter.getChipAnchors();
    assert(anchors !== null, 'getChipAnchors must succeed on Enterprise composer');
    assert(anchors!.container === page.composer, 'Chip container should resolve to block-level <app-composer>');

    await adapter.insertText('<function_result call_id="1">ok</function_result>', {
      source: 'tool-result',
      label: 'Tool Result',
    });

    const chipHost = document.getElementById('mcp-input-chips-host');
    assert(chipHost !== null, '#mcp-input-chips-host should be mounted');
    assert(chipHost!.parentElement === page.composer, 'Chip host should mount directly inside <app-composer>');
    assert(
      chipHost!.nextElementSibling === page.composerInput,
      'Chip host should sit vertically above <app-composer-input>, not beside editor',
    );
  });

  // 5. Turn root recognition, zero historical auto-execute, and regeneration allowance
  await runTest('5. app-chat-turns-agent root recognized, historical replies never auto-run, regeneration runs once', async () => {
    window.__setMockPath('/cid/ws1/sessions/1005');
    const page = mountEnterprisePage();
    const adapter = setupGeminiAdapter();

    // Historical turn present before turn gate initializes
    page.appendUserTurn({ rowKey: 'u-hist-1', turnId: 'turn-u-hist-1', text: 'List projects' });
    const histAgent = page.appendAgentTurn({
      rowKey: 'a-hist-1',
      turnId: 'turn-a-hist-1',
      preText: buildJsonlCallText('webcodex.list_projects', 1, {}),
    });

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string) => {
        calls.push(name);
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    };

    initializeGeminiTurnGate();
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();
    startDirectMonitoring();

    assert(
      isGeminiResponseHistorical(histAgent.pre!) === true,
      'Historical <app-chat-turns-agent> must be marked historical on load',
    );
    await sleep(300);
    assert(calls.length === 0, `Historical turn must not auto-execute, got ${calls.length}`);

    // Armed state + fresh DOM node recreation with same data-row-key (different object reference):
    // proves resolveTurnContainer() recognized <app-chat-turns-agent> itself and recorded data-row-key.
    page.triggerUserSend('Follow-up question');
    histAgent.turn.remove();
    await sleep(60);
    const recreatedHist = page.appendAgentTurn({
      rowKey: 'a-hist-1',
      turnId: 'turn-a-hist-recreated-different-id',
      preText: buildJsonlCallText('webcodex.list_projects', 1, {}),
    });
    await sleep(300);
    assert(
      calls.length === 0,
      `Recreated historical turn with same data-row-key while armed must not auto-execute, got ${calls.length}`,
    );
    assert(
      isGeminiTurnDeferred(recreatedHist.pre!) === true,
      'Recreated historical turn with same data-row-key must be recognized as historical remount while armed',
    );

    // Trigger regeneration on that turn's action bar button
    notifyGeminiRegeneration(recreatedHist.regenButton);
    const regenPre = document.createElement('pre');
    const regenCode = document.createElement('code');
    regenCode.textContent = buildJsonlCallText('webcodex.list_projects', 2, {});
    regenPre.appendChild(regenCode);
    recreatedHist.markdown.innerHTML = '';
    recreatedHist.markdown.appendChild(regenPre);

    await waitFor(() => calls.length === 1, 3000, 'Regenerated turn should auto-execute once');
    await waitFor(() => page.sentMessages.length === 2, 3000, 'Regenerated tool result should be submitted once');
    await sleep(250);
    assert(calls.length === 1, `Regeneration must execute exactly once, got ${calls.length}`);

  });

  // 6. User bubble isolation and two consecutive live turns
  await runTest('6. Quoted tool call in user bubble never runs; two consecutive live turns each run and submit once', async () => {
    window.__setMockPath('/cid/ws1/sessions/1006');
    const page = mountEnterprisePage();
    setupGeminiAdapter();

    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string) => {
        calls.push(name);
        return { content: [{ type: 'text', text: `result-${calls.length}` }] };
      },
    };

    initializeGeminiTurnGate();
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();
    startDirectMonitoring();

    // Turn 1: user bubble quotes a tool call -> must NOT auto-execute
    page.triggerUserSend('Run tool 1');
    page.appendUserTurn({
      rowKey: 'u-live-1',
      turnId: 'turn-u-live-1',
      text: 'Quoted call example:',
      withPreCode: buildJsonlCallText('webcodex.list_projects', 99, {}),
    });
    await sleep(300);
    assert(calls.length === 0, `Quoted tool call inside user bubble must never execute, got ${calls.length}`);

    // Live agent response 1
    page.appendAgentTurn({
      rowKey: 'a-live-1',
      turnId: 'turn-a-live-1',
      preText: buildJsonlCallText('webcodex.list_projects', 1, {}),
    });
    await waitFor(() => calls.length === 1, 3000, 'Turn 1 tool call should auto-execute');
    await waitFor(() => page.sentMessages.length === 2, 3000, 'Turn 1 tool result should be submitted');
    page.appendUserTurn({
      rowKey: 'u-live-res-1',
      turnId: 'turn-u-live-res-1',
      text: page.sentMessages[1],
    });

    // Live agent response 2
    page.appendAgentTurn({
      rowKey: 'a-live-2',
      turnId: 'turn-a-live-2',
      preText: buildJsonlCallText('webcodex.read_files', 2, { path: 'README.md' }),
    });
    await waitFor(() => calls.length === 2, 3000, 'Turn 2 tool call should auto-execute');
    await waitFor(() => page.sentMessages.length === 3, 3000, 'Turn 2 tool result should be submitted');
    await sleep(250);
    assert(calls.length === 2, `Expected exactly 2 tool calls across 2 turns, got ${calls.length}`);
    assert(page.sentMessages.length === 3, `Expected 1 user prompt + 2 tool results, got ${page.sentMessages.length}`);
  });

  // 7. Exact routing, same-CID first-turn migration, and cross-CID/cross-session cancellation
  await runTest('7. Exact Enterprise routing, same-CID migration allowed, cross-CID and cross-session cancel pending delivery', async () => {
    const adapter = setupGeminiAdapter();

    const checkRoute = (path: string, expectedSupported: boolean, expectedChat: boolean) => {
      window.__setMockPath(path);
      assert(
        adapter.isSupported() === expectedSupported,
        `isSupported() for ${path} expected ${expectedSupported}`,
      );
      assert(
        isGeminiEnterpriseChatPath(path) === expectedChat,
        `isGeminiEnterpriseChatPath(${path}) expected ${expectedChat}`,
      );
    };

    checkRoute('/', true, false);
    checkRoute('/cid/ws1', true, true);
    checkRoute('/cid/ws1/sessions/1001', true, true);
    checkRoute('/cid/ws1/extra', false, false);
    checkRoute('/cid/ws1/sessions/1001/extra', false, false);
    checkRoute('/signup/gemini_team', false, false);

    assert(isGeminiEnterpriseNewChatPath('/cid/ws1') === true, '/cid/ws1 must be enterprise new chat path');
    assert(isGeminiNewChatPath('/cid/ws1') === true, '/cid/ws1 must be gemini new chat path');
    assert(
      isGeminiEnterpriseConcreteChatPath('/cid/ws1/sessions/1001') === true,
      '/cid/ws1/sessions/1001 must be enterprise concrete chat path',
    );
    assert(
      isGeminiConcreteChatPath('/cid/ws1/sessions/1001') === true,
      '/cid/ws1/sessions/1001 must be gemini concrete chat path',
    );
    assert(getGeminiConversationScopeKey('/cid/WS1/sessions/1001') === 'cid:ws1', 'CID scope key must lowercase CID');

    // SidebarManager navigation preservation vs non-chat route destroy
    const sidebarManager = SidebarManager.getInstance('gemini');
    let destroyCount = 0;
    const origDestroy = sidebarManager.destroy.bind(sidebarManager);
    (sidebarManager as any).destroy = () => {
      destroyCount++;
    };
    try {
      window.__setMockPath('/cid/ws1');
      assert((sidebarManager as any).isNavigationEvent() === true, 'SidebarManager should preserve /cid/ws1');
      sidebarManager.safeDestroy();
      assert(destroyCount === 0, 'safeDestroy() must not destroy on /cid/ws1');

      window.__setMockPath('/cid/ws1/sessions/1001');
      assert((sidebarManager as any).isNavigationEvent() === true, 'SidebarManager should preserve /cid/ws1/sessions/1001');
      sidebarManager.safeDestroy();
      assert(destroyCount === 0, 'safeDestroy() must not destroy on /cid/ws1/sessions/1001');

      window.__setMockPath('/signup/gemini_team');
      assert((sidebarManager as any).isNavigationEvent() === false, 'SidebarManager must not preserve /signup/gemini_team');
      sidebarManager.safeDestroy();
      assert(destroyCount === 1, 'safeDestroy() must destroy on /signup/gemini_team');
    } finally {
      (sidebarManager as any).destroy = origDestroy;
    }

    // 7a. Same-CID first-turn migration: /cid/ws1 -> /cid/ws1/sessions/1001 delivers once
    window.__setMockPath('/cid/ws1');
    const page1 = mountEnterprisePage();
    let resolveTool1!: () => void;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () =>
        new Promise(resolve => {
          resolveTool1 = () => resolve({ content: [{ type: 'text', text: 'migrated-ok' }] });
        }),
    };
    initializeGeminiTurnGate();
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();
    startDirectMonitoring();

    page1.triggerUserSend('Start in ws1');
    page1.appendUserTurn({ rowKey: 'u-mig-1', turnId: 't-u-mig-1', text: 'Start in ws1' });
    page1.appendAgentTurn({
      rowKey: 'a-mig-1',
      turnId: 't-a-mig-1',
      preText: buildJsonlCallText('webcodex.list_projects', 1, {}),
    });
    await waitFor(() => typeof resolveTool1 === 'function', 3000, 'Tool 1 did not start');

    // Platform assigns session ID under same CID
    history.pushState({}, '', '/cid/ws1/sessions/1001');
    resolveTool1();
    await waitFor(
      () => page1.sentMessages.length === 2,
      3000,
      `Same-CID migration should still submit tool result, got sent=${page1.sentMessages.length}`,
    );

    // 7b. Cross-CID switch: /cid/ws1 -> /cid/ws2/sessions/1001 cancels pending delivery
    resetGeminiTurnGateForTests();
    stopDirectMonitoring();
    automationService.cleanup();
    inputChips.teardown();
    renderedFunctionBlocks.clear();
    window.__setMockPath('/cid/ws1');
    const page2 = mountEnterprisePage();
    setupGeminiAdapter();
    let resolveTool2!: () => void;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () =>
        new Promise(resolve => {
          resolveTool2 = () => resolve({ content: [{ type: 'text', text: 'cross-cid-should-cancel' }] });
        }),
    };
    initializeGeminiTurnGate();
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();
    startDirectMonitoring();

    page2.triggerUserSend('Start in ws1');
    page2.appendUserTurn({ rowKey: 'u-xcid-1', turnId: 't-u-xcid-1', text: 'Start in ws1' });
    page2.appendAgentTurn({
      rowKey: 'a-xcid-1',
      turnId: 't-a-xcid-1',
      preText: buildJsonlCallText('webcodex.list_projects', 2, {}),
    });
    await waitFor(() => typeof resolveTool2 === 'function', 3000, 'Tool 2 did not start');

    history.pushState({}, '', '/cid/ws2/sessions/1001');
    resolveTool2();
    await sleep(400);
    assert(
      page2.sentMessages.length === 1,
      `Cross-CID navigation must cancel pending tool result delivery, got sent=${page2.sentMessages.length}`,
    );

    // 7c. Cross-session switch: /cid/ws1/sessions/1001 -> /cid/ws1/sessions/1002 cancels pending delivery
    resetGeminiTurnGateForTests();
    stopDirectMonitoring();
    automationService.cleanup();
    inputChips.teardown();
    renderedFunctionBlocks.clear();
    window.__setMockPath('/cid/ws1/sessions/1001');
    const page3 = mountEnterprisePage();
    setupGeminiAdapter();
    let resolveTool3!: () => void;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () =>
        new Promise(resolve => {
          resolveTool3 = () => resolve({ content: [{ type: 'text', text: 'cross-session-should-cancel' }] });
        }),
    };
    initializeGeminiTurnGate();
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();
    startDirectMonitoring();

    page3.triggerUserSend('Run in session 1001');
    page3.appendUserTurn({ rowKey: 'u-xsess-1', turnId: 't-u-xsess-1', text: 'Run in session 1001' });
    page3.appendAgentTurn({
      rowKey: 'a-xsess-1',
      turnId: 't-a-xsess-1',
      preText: buildJsonlCallText('webcodex.list_projects', 3, {}),
    });
    await waitFor(() => typeof resolveTool3 === 'function', 3000, 'Tool 3 did not start');

    history.pushState({}, '', '/cid/ws1/sessions/1002');
    resolveTool3();
    await sleep(400);
    assert(
      page3.sentMessages.length === 1,
      `Cross-session navigation must cancel pending tool result delivery, got sent=${page3.sentMessages.length}`,
    );
  });

  // 8. Non-destructive folding for function_result, MCP Instructions, and MCP Reminder
  await runTest('8. Non-destructive folding hides bubble, preserves ai-element-action-bar, and cleans up orphans', async () => {
    window.__setMockPath('/cid/ws1/sessions/1008');
    const page = mountEnterprisePage();
    syncGeminiRendererConfig();
    startFunctionResultMonitoring();

    const cases = [
      {
        rowKey: 'u-fold-res',
        text: '<function_result call_id="1">\nresult body\n</function_result>',
      },
      {
        rowKey: 'u-fold-inst',
        text: "[SuperAssistant tools — provided by the user's browser extension]\n<system>You have real tools via MCP SuperAssistant.</system>\nUser request starts here:\nHello",
      },
      {
        rowKey: 'u-fold-rem',
        text: '[MCP SuperAssistant reminder]\nPlease emit JSONL tool calls.\n\nContinue with next step.',
      },
    ];

    const mounted = cases.map((c, idx) =>
      page.appendUserTurn({ rowKey: c.rowKey, turnId: `turn-${idx}`, text: c.text }),
    );
    processFunctionResults();

    for (const [idx, item] of mounted.entries()) {
      assert(
        !isElementVisiblyRendered(item.bubble),
        `Case ${idx}: original ai-element-user-query-bubble must be hidden after non-destructive fold`,
      );
      assert(
        isElementVisiblyRendered(item.actionBar),
        `Case ${idx}: ai-element-action-bar must remain intact and visible`,
      );
      const siblingCard = item.userQuery.querySelector(`[${FOLDED_MOUNT_ATTR}]`);
      assert(siblingCard !== null, `Case ${idx}: folded sibling card must be mounted inside ai-element-user-query`);
      assert(!item.bubble.contains(siblingCard!), `Case ${idx}: folded card must be a sibling, not inside the bubble`);
    }

    // Remove one turn and verify orphan cleanup
    mounted[0].bubble.remove();
    processFunctionResults();
    assert(
      mounted[0].userQuery.querySelector(`[${FOLDED_MOUNT_ATTR}]`) === null,
      'Removing folded bubble must clean up sibling fold mount without leaving orphans',
    );

    // Update another bubble to plain text -> original bubble restored, sibling fold removed
    mounted[1].bubble.textContent = 'Just a normal user question now';
    processFunctionResults();
    assert(
      isElementVisiblyRendered(mounted[1].bubble),
      'Updating folded bubble to normal prose must restore original bubble visibility',
    );
    assert(
      mounted[1].userQuery.querySelector(`[${FOLDED_MOUNT_ATTR}]`) === null,
      'Updating folded bubble to normal prose must remove sibling fold card',
    );
  });

  // 9. Thinking timeline & response footer excluded from shorthand-only check
  await runTest('9. app-thinking-timeline and app-chat-turns-response-footer do not break isGeminiShorthandOnlyResponse', async () => {
    window.__setMockPath('/cid/ws1/sessions/1009');
    const page = mountEnterprisePage();
    (window as any).__mcpToolEnablement = ['webcodex.list_projects'];

    const agent = page.appendAgentTurn({
      rowKey: 'a-short-1',
      turnId: 't-a-short-1',
      thinkingText: 'Let me inspect the projects first using',
      thinkingCode: 'webcodex.list_projects',
      preText: JSON.stringify({ tool: 'webcodex.list_projects', args: {} }),
      footerText: 'Sources & Actions',
    });

    assert(
      isGeminiShorthandOnlyResponse(agent.turn, agent.pre!) === true,
      'app-thinking-timeline (with text & inline code) and app-chat-turns-response-footer must be ignored by isGeminiShorthandOnlyResponse',
    );

    // Negative control: real prose outside thinking timeline / footer must still fail shorthand-only check
    const agentWithProse = page.appendAgentTurn({
      rowKey: 'a-short-2',
      turnId: 't-a-short-2',
      thinkingText: 'Thinking...',
      proseText: 'Here is an example JSON payload:',
      preText: JSON.stringify({ tool: 'webcodex.list_projects', args: {} }),
      footerText: 'Footer',
    });
    assert(
      isGeminiShorthandOnlyResponse(agentWithProse.turn, agentWithProse.pre!) === false,
      'Actual markdown prose alongside shorthand block must return false',
    );

    // Negative control: model-authored <h3> inside <ai-element-markdown> must NOT be stripped
    const agentWithMarkdownH3 = page.appendAgentTurn({
      rowKey: 'a-short-3',
      turnId: 't-a-short-3',
      preText: JSON.stringify({ tool: 'webcodex.list_projects', args: {} }),
    });
    const mdH3 = document.createElement('h3');
    mdH3.textContent = 'Model authored heading';
    agentWithMarkdownH3.markdown.prepend(mdH3);
    assert(
      isGeminiShorthandOnlyResponse(agentWithMarkdownH3.turn, agentWithMarkdownH3.pre!) === false,
      'Model-authored <h3> inside <ai-element-markdown> must still fail shorthand-only check',
    );
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
