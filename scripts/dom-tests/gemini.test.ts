// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { GeminiAdapter } from '@src/plugins/adapters/gemini.adapter';
import { inputChips } from '@src/services/input-chips';
import { automationService } from '@src/services/automation.service';
import {
  createStalledIndicator,
  startStalledStreamDetection,
  stopStalledStreamDetection,
} from '@src/render_prescript/src/observer/stalledStreamHandler';
import {
  monitorNode,
  abruptlyEndedStreams,
  completedStreams,
  streamingObservers,
  streamingLastUpdated,
} from '@src/render_prescript/src/observer/streamObserver';
import { checkForUnprocessedFunctionCalls } from '@src/render_prescript/src/observer/mutationObserver';
import { useUIStore } from '@src/stores/ui.store';
import { useToolStore } from '@src/stores/tool.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { generateInstructionReminder } from '@src/components/sidebar/Instructions/instructionGeneratorCompact';
import { renderFunctionCall, renderedFunctionBlocks, processedElements, performanceCleanup } from '@src/render_prescript/src/renderer/functionBlock';
import { renderFunctionResult } from '@src/render_prescript/src/renderer/functionResult';
import { initializeGeminiTurnGate, notifyGeminiSubmission, resetGeminiTurnGateForTests } from '@src/render_prescript/src/provenance/geminiTurnGate';
import { getPreviousExecution } from '@src/render_prescript/src/mcpexecute/storage';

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

function mountGeminiDom(sendLabel = 'Send message') {
  document.body.innerHTML = '';
  const container = document.createElement('div');
  container.className = 'input-area-container';
  const inputArea = document.createElement('div');
  inputArea.className = 'input-area';
  const editor = document.createElement('div');
  editor.className = 'ql-editor textarea new-input-ui';
  editor.setAttribute('contenteditable', 'true');
  Object.assign(editor.style, { width: '300px', height: '40px', display: 'block' });

  const btn = document.createElement('button');
  btn.type = 'button';
  Object.assign(btn.style, { width: '36px', height: '36px', display: 'inline-block' });

  const sentMessages: string[] = [];
  let stopMode = false;

  const syncBtn = () => {
    if (stopMode) {
      btn.className = 'stop-button';
      btn.setAttribute('aria-label', 'Stop generating');
      btn.removeAttribute('disabled');
      btn.removeAttribute('aria-disabled');
    } else {
      btn.className = 'send-button';
      btn.setAttribute('aria-label', sendLabel);
      if ((editor.textContent || '').trim()) {
        btn.disabled = false;
        btn.removeAttribute('aria-disabled');
      } else {
        btn.disabled = true;
        btn.setAttribute('aria-disabled', 'true');
      }
    }
  };

  editor.addEventListener('input', syncBtn);
  btn.addEventListener('click', () => {
    if (stopMode || btn.disabled) return;
    sentMessages.push(editor.textContent || '');
    editor.textContent = '';
    syncBtn();
  });

  syncBtn();
  inputArea.append(editor, btn);
  container.appendChild(inputArea);
  document.body.appendChild(container);

  return {
    editor,
    btn,
    sentMessages,
    setStop: (s: boolean) => {
      stopMode = s;
      syncBtn();
    },
  };
}

function setupGeminiAdapter(): GeminiAdapter {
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
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoDiscovery: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
    },
  }));
  useToolStore.setState(state => ({
    ...state,
    availableTools: [{ name: 'run_shell', description: 'Run shell', schema: '{}' }],
    enabledTools: new Set(['run_shell']),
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

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    localStorage.clear();
    performanceCleanup.clearAllCaches();
    (window as any).__mcpExecPending = 0;
    (window as any).__mcpAutoExecScheduled = 0;
    renderedFunctionBlocks.clear();
    inputChips.teardown();
    automationService.cleanup();
    stopStalledStreamDetection();
    abruptlyEndedStreams.clear();
    completedStreams.clear();
    streamingObservers.forEach(o => o.disconnect());
    streamingObservers.clear();
    streamingLastUpdated.clear();
    resetGeminiTurnGateForTests();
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
    stopStalledStreamDetection();
    resetGeminiTurnGateForTests();
  }
}

async function main() {
  window.__setMockHost('gemini.google.com');

  // Test 1: Stop control visible before flush -> waits cleanly without flushing until Stop clears, then clicks Chinese 发送提示 / 提交
  await runTest('Gemini submitForm waits for Stop to clear before flushing chips and clicks Chinese send label', async () => {
    for (const label of ['发送提示', '提交']) {
      inputChips.teardown();
      window.__setMockPath('/app/chat-stop-wait');
      const page = mountGeminiDom(label);
      const adapter = setupGeminiAdapter();

      await adapter.insertText('<function_result call_id="30">\nERROR: exit 1\n</function_result>', { source: 'tool-result' });
      page.setStop(true);

      setTimeout(() => page.setStop(false), 350);
      const sent = await adapter.submitForm();
      assert(sent === true, `Expected submitForm to succeed after Stop cleared (${label})`);
      assert(page.sentMessages.length === 1, `Expected 1 sent message (${label}), got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('call_id="30"'), 'Sent message should include flushed tool result');
    }
  });

  // Test 2: Aborts cleanly without sending or prematurely flushing chips if user edits or navigates while waiting on Stop
  await runTest('Gemini submitForm aborts cleanly on user edit or navigation while waiting on Stop', async () => {
    {
      window.__setMockPath('/app/chat-edit-abort');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      page.editor.textContent = 'initial';
      page.setStop(true);

      setTimeout(() => {
        page.editor.textContent = 'user typed something else';
        page.setStop(false);
      }, 200);
      const sent = await adapter.submitForm();
      assert(sent === false, 'Expected submitForm to abort on user edit while waiting on Stop');
      assert(page.sentMessages.length === 0, 'Edited draft must not be sent');
    }
    {
      window.__setMockPath('/app/chat-nav-1');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await adapter.insertText('<function_result call_id="31">\nok\n</function_result>', { source: 'tool-result' });
      page.setStop(true);

      setTimeout(() => {
        window.__setMockPath('/app/chat-nav-2');
        page.setStop(false);
      }, 200);
      const sent = await adapter.submitForm();
      assert(sent === false, 'Expected submitForm to abort on navigation while waiting on Stop');
      assert(page.sentMessages.length === 0, 'Must not send into a different conversation');
      assert(!(page.editor.textContent || '').includes('call_id="31"'), 'Chip must not be prematurely flushed into editor before Stop clears');
    }
  });

  // Test 3: Quill whitespace / blank-line normalization after insertText does not abort submission
  await runTest('Gemini submitForm survives Quill whitespace normalization after insertText', async () => {
    window.__setMockPath('/app/chat-quill-ws');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await adapter.insertText('<function_result call_id="32">\nLine A\n\nLine B\n</function_result>', { source: 'tool-result' });

    page.editor.addEventListener('input', () => {
      setTimeout(() => {
        page.editor.textContent = (page.editor.textContent || '').replace(/\n+/g, '  ');
      }, 60);
    }, { once: true });

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to tolerate Quill whitespace normalization');
    assert(page.sentMessages.length === 1, 'Expected 1 sent message');
  });

  // Test 4: Post-flush transient Stop control waits until deadline instead of aborting on first tick
  await runTest('Gemini submitForm waits out transient post-flush Stop control and Quill normalization', async () => {
    window.__setMockPath('/app/chat-post-flush-stop');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await adapter.insertText('<function_result call_id="33">\nResult body\n</function_result>', { source: 'tool-result' });

    page.editor.addEventListener('input', () => {
      page.setStop(true);
      page.editor.textContent = (page.editor.textContent || '').replace(/\n+/g, ' ');
      setTimeout(() => page.setStop(false), 250);
    }, { once: true });

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to wait out post-flush transient Stop');
    assert(page.sentMessages.length === 1, 'Expected 1 sent message');
    assert(page.sentMessages[0].includes('Result body'), 'Message body preserved');
  });

  // Test 5: createStalledIndicator removes .spinner and streamObserver detects stalled -s1 multi-call segment
  await runTest('Truncated multi-call segment -s1 triggers stream-abruptly-ended and removes .spinner', async () => {
    document.body.innerHTML = '';
    startStalledStreamDetection();

    const pre = document.createElement('pre');
    pre.setAttribute('data-block-id', 'block-multi');
    pre.textContent = [
      '{"type":"function_call_start","name":"tool_a","call_id":1}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"broken...',
    ].join('\n');

    const card0 = document.createElement('div');
    card0.className = 'function-block function-complete';
    card0.setAttribute('data-block-id', 'block-multi');

    const card1 = document.createElement('div');
    card1.className = 'function-block function-loading';
    card1.setAttribute('data-block-id', 'block-multi-s1');
    const spinner = document.createElement('div');
    spinner.className = 'spinner';
    card1.appendChild(spinner);

    document.body.append(card0, card1, pre);
    monitorNode(pre, 'block-multi');

    await sleep(3500);

    assert(!card1.classList.contains('function-loading'), 'card1 should lose function-loading class');
    assert(card1.classList.contains('function-stalled'), 'card1 should gain function-stalled class');
    assert(card1.querySelector('.spinner') === null, 'card1 .spinner node must be removed');
    assert(card1.querySelector('.stalled-indicator') !== null, 'card1 should show stalled indicator');

    const manualCard = document.createElement('div');
    manualCard.className = 'function-block function-loading';
    manualCard.innerHTML = '<div class="spinner"></div>';
    createStalledIndicator('block-manual', manualCard, true);
    assert(manualCard.querySelector('.spinner') === null, 'createStalledIndicator must remove .spinner');
    assert(manualCard.classList.contains('function-stalled'), 'createStalledIndicator must add function-stalled');
  });

  // Test 6: Remind inserts lightweight MCP Reminder chip and flushes cleanly with user draft on submit
  await runTest('Gemini Remind chip inserts lightweight reminder and flushes with draft', async () => {
    window.__setMockPath('/app/chat-remind-chip');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    const reminder = generateInstructionReminder([
      { name: 'webcodex.list_projects', schema: '{}', description: 'List projects.' },
      { name: 'webcodex.run_shell', schema: '{}', description: 'Run shell.' },
      { name: 'webcodex.edit_project_files', schema: '{}', description: 'Edit files.' },
    ], false);
    assert(reminder.length > 0 && reminder.length < 750, `Expected compact reminder, got ${reminder.length} chars`);

    const ok = await adapter.insertText(reminder, { source: 'instructions', label: 'MCP Reminder' });
    assert(ok === true, 'Expected insertText for MCP Reminder to succeed');

    const sent = await adapter.submitForm();
    assert(sent === true, 'Expected submitForm to flush and send MCP Reminder');
    assert(page.sentMessages.length === 1, 'Expected 1 sent message');
    assert(page.sentMessages[0].includes('[MCP SuperAssistant reminder]'), 'Sent message must include reminder header');
  });

  const makeJsonlPre = (blockId: string, name: string, callId: number, command: string, complete = true): HTMLPreElement => {
    const pre = document.createElement('pre');
    pre.setAttribute('data-block-id', blockId);
    const lines = [
      JSON.stringify({ type: 'function_call_start', name, call_id: callId }),
      JSON.stringify({ type: 'parameter', key: 'command', value: command }),
    ];
    if (complete) {
      lines.push(JSON.stringify({ type: 'function_call_end', call_id: callId }));
    }
    pre.textContent = lines.join('\n');
    return pre;
  };

  // Test 7: Gemini historical-conversation replay gate
  await runTest('Gemini turn gate blocks historical cards across reload/hydration/navigation and allows current turn & live streams', async () => {
    window.__setMockPath('/app/chat-history');
    document.body.innerHTML = '';

    let autoExecCalls: Array<{ name: string; command: string }> = [];
    (window as any).__mcpAutomationState = {
      autoExecute: true,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: true,
      autoExecuteDelay: 0,
    };
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string, args: any) => {
        autoExecCalls.push({ name, command: String(args?.command ?? '') });
        return 'ok';
      },
    };

    // Mount existing history BEFORE initializeGeminiTurnGate + render
    const oldTurn1 = document.createElement('model-response');
    const preOld1 = makeJsonlPre('hist-1', 'run_shell', 38, 'pnpm -F @extension/content-script type-check');
    oldTurn1.appendChild(preOld1);
    const userQuery1 = document.createElement('user-query');
    userQuery1.textContent = 'Earlier question';
    document.body.append(oldTurn1, userQuery1);

    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();

    assert(renderFunctionCall(preOld1, { current: false }), 'hist-1 should render');

    // Late-hydrated historical final response (including incremental partial->complete hydration WITHOUT Stop button)
    const lateHistTurn = document.createElement('model-response');
    const preLateHist = makeJsonlPre('hist-2', 'run_shell', 39, 'echo late-history', false);
    lateHistTurn.appendChild(preLateHist);
    document.body.appendChild(lateHistTurn);
    assert(renderFunctionCall(preLateHist, { current: false }), 'hist-2 partial should render');
    preLateHist.textContent = makeJsonlPre('hist-2', 'run_shell', 39, 'echo late-history', true).textContent;
    assert(renderFunctionCall(preLateHist, { current: false }), 'hist-2 complete should render');

    await sleep(750);
    assert(autoExecCalls.length === 0, `Historical Gemini cards must not auto-execute, got ${autoExecCalls.length}`);

    // Manual Run click still works on historical card, without dispatching auto-delivery events into chat
    let completionEvents = 0;
    const onComplete = () => {
      completionEvents++;
    };
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    const manualBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="hist-1"] .execute-button');
    assert(manualBtn !== null, 'hist-1 must have manual Run button');
    manualBtn!.click();
    await sleep(50);
    document.removeEventListener('mcp:tool-execution-complete', onComplete);
    assert(autoExecCalls.length === 1 && autoExecCalls[0].command.includes('type-check'), 'Manual click on historical card must execute');
    assert(completionEvents === 0, `Manual Run on historical Gemini card must not auto-deliver, got ${completionEvents} event(s)`);

    // Navigate to /app (new chat), submit prompt (via trusted Enter), migrate /app -> /app/new-123
    autoExecCalls = [];
    window.__setMockPath('/app');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    page.editor.textContent = 'Run new task';
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    page.editor.dispatchEvent(enterEv);

    window.__setMockPath('/app/new-123');
    const oldInsertedBeforeLatest = document.createElement('model-response');
    const prePrior = makeJsonlPre('prior-in-chat', 'run_shell', 40, 'echo prior-turn');
    oldInsertedBeforeLatest.appendChild(prePrior);
    const latestUserQuery = document.createElement('user-query');
    latestUserQuery.textContent = 'Run new task';
    const currentResponse = document.createElement('model-response');
    const preCurrent = makeJsonlPre('cur-1', 'run_shell', 41, 'echo current-turn');
    currentResponse.appendChild(preCurrent);
    document.body.append(oldInsertedBeforeLatest, latestUserQuery, currentResponse);

    renderFunctionCall(prePrior, { current: false });
    renderFunctionCall(preCurrent, { current: false });
    await sleep(750);
    assert(
      autoExecCalls.length === 1 && autoExecCalls[0].command === 'echo current-turn',
      `Only current-turn card should auto-execute, got ${JSON.stringify(autoExecCalls)}`,
    );

    // Navigating to a different conversation disarms the gate and blocks its cards
    autoExecCalls = [];
    window.__setMockPath('/app/other-456');
    const otherChatResponse = document.createElement('model-response');
    const preOther = makeJsonlPre('other-1', 'run_shell', 42, 'echo other-chat');
    otherChatResponse.appendChild(preOther);
    document.body.appendChild(otherChatResponse);
    renderFunctionCall(preOther, { current: false });
    await sleep(750);
    assert(autoExecCalls.length === 0, 'Cards in another conversation after navigation must not auto-execute');

    // Live-streaming regeneration (incomplete -> complete with visible Stop button) without composer send still auto-executes
    autoExecCalls = [];
    const regenStop = document.createElement('button');
    regenStop.className = 'stop-button';
    regenStop.setAttribute('aria-label', 'Stop generating');
    Object.assign(regenStop.style, { width: '36px', height: '36px', display: 'inline-block' });
    document.body.appendChild(regenStop);
    const regenResponse = document.createElement('model-response');
    const preRegen = makeJsonlPre('regen-1', 'run_shell', 43, 'echo live-regen', false);
    regenResponse.appendChild(preRegen);
    document.body.appendChild(regenResponse);
    renderFunctionCall(preRegen, { current: false });
    preRegen.textContent = makeJsonlPre('regen-1', 'run_shell', 43, 'echo live-regen', true).textContent;
    regenStop.remove();
    renderFunctionCall(preRegen, { current: false });
    await sleep(750);
    assert(
      autoExecCalls.length === 1 && autoExecCalls[0].command === 'echo live-regen',
      `Live streaming regeneration should auto-execute, got ${JSON.stringify(autoExecCalls)}`,
    );
    void adapter;
  });

  // Test 8: Failed mcpClient.callTool invocation is recorded in storeExecutedFunction while pre-flight !isReady() and context-invalid errors are not
  await runTest('Failed callTool execution is persisted in execution history while pre-flight !isReady and context-invalid are not', async () => {
    window.__setMockPath('/app/chat-fail-history');
    document.body.innerHTML = '';
    (window as any).__mcpAutomationState = {
      autoExecute: false,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: false,
    };

    const preFail = makeJsonlPre('fail-1', 'run_shell', 50, 'echo fail-me');
    const preNotReady = makeJsonlPre('notready-1', 'run_shell', 51, 'echo not-ready');
    const preCtxInvalid = makeJsonlPre('ctxinvalid-1', 'run_shell', 52, 'echo ctx-invalid');
    document.body.append(preFail, preNotReady, preCtxInvalid);

    renderFunctionCall(preFail, { current: false });
    renderFunctionCall(preNotReady, { current: false });
    renderFunctionCall(preCtxInvalid, { current: false });

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Command exited with status 1');
      },
    };
    const failBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="fail-1"] .execute-button');
    assert(failBtn !== null, 'fail-1 Run button must exist');
    failBtn!.click();
    await sleep(50);

    const failCard = document.querySelector('.function-block[data-block-id="fail-1"]');
    assert(failCard?.classList.contains('exec-error'), 'fail-1 should be marked exec-error');

    const recordedFail = getPreviousExecution('run_shell', '50', '');
    // Verify via storage key scan using actual computed signature
    const rawHistory = JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}');
    const bucket = rawHistory[window.location.href] || {};
    const failEntries = Object.values(bucket).filter((e: any) => e.functionName === 'run_shell' && e.callId === '50');
    assert(failEntries.length === 1, `Expected failed call_id=50 to be stored in execution history, got ${failEntries.length}`);
    void recordedFail;

    let ctxEvents = 0;
    const onCtxComplete = () => {
      ctxEvents++;
    };
    document.addEventListener('mcp:tool-execution-complete', onCtxComplete);
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Extension context is invalid - cannot send message');
      },
    };
    const ctxBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="ctxinvalid-1"] .execute-button');
    assert(ctxBtn !== null, 'ctxinvalid-1 Run button must exist');
    ctxBtn!.click();
    await sleep(50);
    document.removeEventListener('mcp:tool-execution-complete', onCtxComplete);
    assert(ctxEvents === 0, `Context-invalid error must not dispatch completion event, got ${ctxEvents}`);

    (window as any).mcpClient = {
      isReady: () => false,
      callTool: async () => 'should not run',
    };
    const notReadyBtn = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="notready-1"] .execute-button');
    assert(notReadyBtn !== null, 'notready-1 Run button must exist');
    notReadyBtn!.click();
    await sleep(50);

    const rawAfter = JSON.parse(localStorage.getItem('mcp_url_based_function_history') || '{}');
    const bucketAfter = rawAfter[window.location.href] || {};
    const notReadyEntries = Object.values(bucketAfter).filter(
      (e: any) => e.functionName === 'run_shell' && (e.callId === '51' || e.callId === '52'),
    );
    assert(notReadyEntries.length === 0, 'Pre-flight !isReady and context-invalid exits must not be stored in execution history');
  });

  await runTest('Gemini mounts chip bar above grid .text-input-field so 3+ chips never shift or crush editor', async () => {
    document.body.innerHTML = '';
    const container = document.createElement('div');
    container.className = 'input-area-container';
    Object.assign(container.style, { display: 'block', width: '760px' });

    const inputArea = document.createElement('div');
    inputArea.className = 'input-area';
    Object.assign(inputArea.style, { display: 'flex', flexDirection: 'column', width: '100%' });

    const textInputField = document.createElement('div');
    textInputField.className = 'text-input-field';
    Object.assign(textInputField.style, {
      display: 'grid',
      gridTemplateColumns: 'auto 1fr auto',
      width: '100%',
      alignItems: 'center',
    });

    const leading = document.createElement('div');
    leading.className = 'leading-actions-wrapper';
    Object.assign(leading.style, { width: '48px', height: '40px' });

    const textareaWrapper = document.createElement('div');
    textareaWrapper.className = 'text-input-field_textarea-wrapper';
    Object.assign(textareaWrapper.style, { minWidth: '0', width: '100%' });

    const editor = document.createElement('div');
    editor.className = 'ql-editor textarea new-input-ui';
    editor.setAttribute('contenteditable', 'true');
    Object.assign(editor.style, { display: 'block', width: '100%', minHeight: '40px' });
    textareaWrapper.appendChild(editor);

    const trailing = document.createElement('div');
    trailing.className = 'trailing-actions-wrapper';
    Object.assign(trailing.style, { width: '200px', height: '40px' });
    const micBtn = document.createElement('button');
    micBtn.type = 'button';
    micBtn.setAttribute('aria-label', 'Microphone');
    trailing.appendChild(micBtn);

    textInputField.append(leading, textareaWrapper, trailing);
    inputArea.appendChild(textInputField);
    container.appendChild(inputArea);
    document.body.appendChild(container);

    const adapter = setupGeminiAdapter();
    const baseline = editor.getBoundingClientRect();
    assert(baseline.width > 0 && baseline.height > 0, `Expected non-zero baseline editor box, got ${baseline.width}x${baseline.height}`);

    for (let i = 1; i <= 3; i++) {
      const ok = await adapter.insertText(`<function_result call_id="${i}">tool output payload ${i} ${'x'.repeat(240)}</function_result>`, {
        source: 'tool-result',
      });
      assert(ok, `insertText #${i} must succeed`);

      const chipHost = document.getElementById('mcp-input-chips-host');
      assert(chipHost !== null, `Chip host must exist after insert #${i}`);
      assert(
        chipHost!.parentElement === inputArea,
        `Chip host must mount in .input-area (not .text-input-field), got ${chipHost!.parentElement?.className}`,
      );

      const rect = editor.getBoundingClientRect();
      assert(
        Math.abs(rect.left - baseline.left) <= 1,
        `Editor left shifted after insert #${i}: baseline=${baseline.left}, got=${rect.left}`,
      );
      assert(
        rect.width > 0 && Math.abs(rect.width - baseline.width) <= 1,
        `Editor width changed after insert #${i}: baseline=${baseline.width}, got=${rect.width}`,
      );
      assert(rect.height > 0, `Editor height collapsed after insert #${i}: ${rect.height}`);
    }

    const chipHost = document.getElementById('mcp-input-chips-host');
    const renderedChips = chipHost?.shadowRoot?.querySelectorAll('.chip') ?? [];
    assert(renderedChips.length === 3, `Expected 3 rendered chips, got ${renderedChips.length}`);
    inputChips.teardown();
  });

  // Test 10: Multi-call JSONL completes Card 2 (-s1) even when Card 1 already has .function-complete
  await runTest('Multi-call JSONL renders final chunk of 2nd card even after 1st card already completed', async () => {
    document.body.innerHTML = '';

    const pre = document.createElement('pre');
    // Step 1: Call 1 partial -> initial render leaves Card 0 loading
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
    ].join('\n');
    document.body.appendChild(pre);

    assert(checkForUnprocessedFunctionCalls() === 1, 'Expected initial block to render');
    const assignedId = pre.getAttribute('data-block-id')!;
    const card0 = document.querySelector<HTMLElement>(`.function-block[data-block-id="${assignedId}"]`)!;
    assert(card0.classList.contains('function-loading'), 'Card 0 should start loading');

    // Step 2: Call 1 ends -> transitions Card 0 to .function-complete
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');
    assert(renderFunctionCall(pre, { current: false }) === true, 'Call 1 completion render should run');
    assert(card0.classList.contains('function-complete'), 'Card 0 should now have .function-complete');

    // Step 3: Call 2 starts (incomplete) -> creates Card 1 (-s1) in .function-loading
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"webcodex.read_files","call_id":2}',
      '{"type":"parameter","key":"project","value":"~p1"}',
    ].join('\n');
    assert(renderFunctionCall(pre, { current: false }) === true, 'Call 2 partial render should run');
    const card1 = document.querySelector<HTMLElement>(`.function-block[data-block-id="${assignedId}-s1"]`)!;
    assert(card1 !== null, 'Card 1 (-s1) must exist');
    assert(card1.classList.contains('function-loading'), 'Card 1 should start in function-loading');

    // Step 4: Call 2 final chunk (`items` + `function_call_end`) flips functionInfo.isComplete = true
    // while Card 0 ALREADY has .function-complete. Card 1 must NOT be skipped!
    pre.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":1}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"webcodex.read_files","call_id":2}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"items","value":[{"path":"detailed-design.md","start_line":1,"limit":50}]}',
      '{"type":"function_call_end","call_id":2}',
    ].join('\n');
    assert(renderFunctionCall(pre, { current: false }) === true, 'Call 2 completion render must NOT be skipped');
    assert(!card1.classList.contains('function-loading'), 'Card 1 must lose function-loading');
    assert(card1.classList.contains('function-complete'), 'Card 1 must gain function-complete');
    assert(card1.querySelector('.spinner') === null, 'Card 1 .spinner must be removed');
    assert(card1.querySelector('.execute-button') !== null, 'Card 1 must render Run button');
    assert(card1.textContent?.includes('detailed-design.md'), 'Card 1 must include final items parameter');
  });

  // Test 11: Structured MCP 400 / JSON-RPC errors mentioning `timeout_secs` stay verbatim while real timeouts stay friendly
  await runTest('Structured MCP 400 error containing timeout_secs is preserved verbatim while plain timeout shows friendly message', async () => {
    document.body.innerHTML = '';
    localStorage.clear();
    (window as any).__mcpAutomationSettings = {
      autoExecute: false,
      autoInsert: false,
      autoSubmit: false,
      autoDiscovery: true,
      autoExecuteDelay: 0,
    };

    const preA = document.createElement('pre');
    preA.setAttribute('data-block-id', 'err400-a');
    preA.textContent = [
      '{"type":"function_call_start","name":"webcodex.search_project_texts","call_id":101}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"queries","value":["bad"]}',
      '{"type":"function_call_end","call_id":101}',
    ].join('\n');
    document.body.appendChild(preA);
    assert(renderFunctionCall(preA, { current: false }) === true, 'preA should render');

    const schemaErr =
      'MCP error 400: Streamable HTTP error: Error POSTing to endpoint: {"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"invalid arguments for tool \'search_project_texts\': queries[0]: invalid value or type"}} Expected input_schema: {"timeout_secs":{"type":"integer"}}';
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error(schemaErr);
      },
    };

    const runBtnA = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="err400-a"] .execute-button');
    assert(runBtnA !== null, 'Card A must render Run button');
    runBtnA!.click();
    await sleep(60);

    const errTextA = document.querySelector('.function-block[data-block-id="err400-a"] .function-result-error')?.textContent || '';
    assert(errTextA.includes('MCP error 400'), `Expected MCP error 400 preserved, got: ${errTextA}`);
    assert(errTextA.includes('invalid arguments'), `Expected invalid arguments preserved, got: ${errTextA}`);
    assert(errTextA.includes('timeout_secs'), `Expected timeout_secs preserved, got: ${errTextA}`);
    assert(!errTextA.includes('Request timed out. Please try again.'), `Structured 400 must not be rewritten as timeout: ${errTextA}`);

    const preB = document.createElement('pre');
    preB.setAttribute('data-block-id', 'err400-b');
    preB.textContent = [
      '{"type":"function_call_start","name":"webcodex.run_shell","call_id":102}',
      '{"type":"parameter","key":"project","value":"~p1"}',
      '{"type":"parameter","key":"command","value":"echo ok"}',
      '{"type":"function_call_end","call_id":102}',
    ].join('\n');
    document.body.appendChild(preB);
    assert(renderFunctionCall(preB, { current: false }) === true, 'preB should render');

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('Request timeout after 30000ms');
      },
    };

    const runBtnB = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="err400-b"] .execute-button');
    assert(runBtnB !== null, 'Card B must render Run button');
    runBtnB!.click();
    await sleep(60);

    const errTextB = document.querySelector('.function-block[data-block-id="err400-b"] .function-result-error')?.textContent || '';
    assert(errTextB.includes('Request timed out. Please try again.'), `Plain timeout must still map to friendly message, got: ${errTextB}`);

    const preC = document.createElement('pre');
    preC.setAttribute('data-block-id', 'err-unknown-c');
    preC.textContent = [
      '{"type":"function_call_start","name":"webcodex.edit_file","call_id":103}',
      '{"type":"parameter","key":"path","value":"a.kt"}',
      '{"type":"function_call_end","call_id":103}',
    ].join('\n');
    document.body.appendChild(preC);
    assert(renderFunctionCall(preC, { current: false }) === true, 'preC should render');

    const unknownErr =
      'Unknown tool "webcodex.edit_file" is not available in the current tool list. Do NOT stop or ask the user to refresh tools/list; the tool list is already live. Available tools: webcodex.run_shell, webcodex.check_timeout, webcodex.test_connection. Retry immediately with a valid tool name.';
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error(unknownErr);
      },
    };

    const runBtnC = document.querySelector<HTMLButtonElement>('.function-block[data-block-id="err-unknown-c"] .execute-button');
    assert(runBtnC !== null, 'Card C must render Run button');
    runBtnC!.click();
    await sleep(60);

    const errTextC = document.querySelector('.function-block[data-block-id="err-unknown-c"] .function-result-error')?.textContent || '';
    assert(errTextC.includes('Unknown tool "webcodex.edit_file"'), `Unknown tool message must be preserved, got: ${errTextC}`);
    assert(!errTextC.includes('Connection lost'), `Unknown tool must not be rewritten as connection lost: ${errTextC}`);
    assert(!errTextC.includes('Request timed out'), `Unknown tool must not be rewritten as timeout: ${errTextC}`);
  });

  // Test 12: Remind + user prompt folds as expandable MCP Reminder (not empty Tool result), both with `---` and `<hr>`
  await runTest('Remind merged with user prompt folds as expandable MCP Reminder rather than empty Tool result', async () => {
    document.body.innerHTML = '';

    const reminderBody =
      '[MCP SuperAssistant reminder]\nEmit raw ```jsonl call(s), then STOP for <function_result> (never fabricate):\nCore: webcodex.list_projects.';

    // Case A: Literal `\n\n---\n` separator preserved
    const elA = document.createElement('div');
    elA.className = 'query-content';
    elA.textContent = `Check why auth failed\n\n---\n${reminderBody}`;
    document.body.appendChild(elA);

    assert(renderFunctionResult(elA, { current: false }) === true, 'Remind + prompt (---) must render as system/reminder box');
    assert(elA.querySelector('.function-result-container') === null, 'Remind must NOT render as Tool result');
    const userTextA = elA.querySelector('.system-message-user-text')?.textContent?.trim();
    assert(userTextA === 'Check why auth failed', `Expected user prompt preserved above pill, got: ${userTextA}`);
    const titleA = elA.querySelector('.system-message-container .function-name-text')?.textContent?.trim() || '';
    assert(
      titleA === 'MCP Reminder' || titleA === 'MCP提醒',
      `Expected MCP Reminder header, got: ${titleA}`,
    );
    const btnA = elA.querySelector<HTMLButtonElement>('.system-message-container .expand-button');
    assert(btnA !== null, 'Expected expand button on Remind pill');
    btnA!.click();
    assert(elA.querySelector('.system-message-container')?.classList.contains('expanded'), 'Clicking expand must expand Remind content');
    const contentA = elA.querySelector('.system-message-content')?.textContent || '';
    assert(contentA.includes('[MCP SuperAssistant reminder]') && contentA.includes('Emit raw'), `Expanded Remind must show full body, got: ${contentA}`);

    // Case B: Markdown host converted `\n\n---\n` into `<hr>`, so `---` is absent from textContent
    const elB = document.createElement('div');
    elB.className = 'query-content';
    elB.innerHTML = `<p>Summarize this repo</p><hr><p>${reminderBody}</p>`;
    document.body.appendChild(elB);

    assert(renderFunctionResult(elB, { current: false }) === true, 'Remind + prompt (<hr>) must render as system/reminder box');
    assert(elB.querySelector('.function-result-container') === null, 'Remind (<hr>) must NOT render as Tool result');
    const userTextB = elB.querySelector('.system-message-user-text')?.textContent?.trim();
    assert(userTextB === 'Summarize this repo', `Expected user prompt preserved for <hr>, got: ${userTextB}`);
    elB.querySelector<HTMLButtonElement>('.system-message-container .expand-button')!.click();
    assert(elB.querySelector('.system-message-container')?.classList.contains('expanded'), 'Clicking expand (<hr>) must expand Remind content');
    assert(
      elB.querySelector('.system-message-content')?.textContent?.includes('[MCP SuperAssistant reminder]'),
      'Expanded Remind (<hr>) must contain reminder body',
    );

    // Case C: Plain prompt merely mentioning `<function_result>` without closing tag stays untouched
    const elC = document.createElement('div');
    elC.className = 'query-content';
    elC.textContent = 'Explain what <function_result> tag means';
    document.body.appendChild(elC);
    assert(renderFunctionResult(elC, { current: false }) === false, 'Unpaired <function_result> prose must NOT be collapsed');
  });

  // Test 13: mutationObserver + renderFunctionCall + monitorNode share exact blockId on fresh <pre>
  await runTest('mutationObserver and monitorNode use the exact data-block-id assigned by renderFunctionCall', async () => {
    document.body.innerHTML = '';

    const pre = document.createElement('pre');
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"echo one"}',
    ].join('\n');
    document.body.appendChild(pre);

    assert(pre.getAttribute('data-block-id') === null, 'Fresh <pre> must start without data-block-id');
    assert(checkForUnprocessedFunctionCalls() === 1, 'Expected 1 newly processed function block');

    const assignedId = pre.getAttribute('data-block-id');
    const monitoredId = pre.getAttribute('data-monitored-node');
    assert(!!assignedId, 'renderFunctionCall must assign data-block-id on source <pre>');
    assert(
      monitoredId === assignedId,
      `monitorNode must register exact assigned blockId (expected ${assignedId}, got ${monitoredId})`,
    );
    assert(streamingObservers.has(assignedId!), `streamingObservers must contain ${assignedId}`);
    assert(streamingLastUpdated.has(assignedId!), `streamingLastUpdated must contain ${assignedId}`);
  });

  // Test 14: 3-call batch waits through auto-exec delay of Call 2 and live streaming of Call 3, then submits once
  await runTest('Multi-call batch (3 calls) waits for scheduled auto-exec delay and streaming sibling card before submitting once', async () => {
    window.__setMockPath('/app/chat-multi-call-batch');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();
    notifyGeminiSubmission();

    useUIStore.setState(state => ({
      ...state,
      preferences: {
        ...state.preferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0.9,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    }));
    await automationService.updateAutomationStateOnWindow();

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: any) => {
        await sleep(30);
        return `out:${args?.command ?? ''}`;
      },
    };

    const response = document.createElement('model-response');
    const pre = document.createElement('pre');
    // Call 1 complete, Call 2 still streaming (no data-block-id beforehand!)
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"step-1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"step-2"}',
    ].join('\n');
    response.appendChild(pre);
    document.body.appendChild(response);

    assert(checkForUnprocessedFunctionCalls() === 1, 'Initial multi-call <pre> should process');
    const baseId = pre.getAttribute('data-block-id')!;
    assert(pre.getAttribute('data-monitored-node') === baseId, 'Monitored id must match rendered baseId');

    // Wait for Call 1 to auto-execute (~1400ms with autoExecuteDelay=0.9s + 500ms) and insert Result 1.
    // Call 2 is still streaming (.function-loading).
    const waitForResult1 = Date.now() + 3000;
    while (Date.now() < waitForResult1) {
      if (document.querySelector(`.function-block[data-block-id="${baseId}"] .function-result-success`)) break;
      await sleep(50);
    }
    assert(
      !!document.querySelector(`.function-block[data-block-id="${baseId}"] .function-result-success`),
      'Call 1 should have completed execution',
    );

    // Complete Call 2 (enters 1400ms auto-exec delay -> __mcpAutoExecScheduled > 0) and start streaming Call 3 (-s2).
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"step-1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"step-2"}',
      '{"type":"function_call_end","call_id":2}',
      '{"type":"function_call_start","name":"run_shell","call_id":3}',
      '{"type":"parameter","key":"command","value":"step-3"}',
    ].join('\n');
    renderFunctionCall(pre, { current: false });
    assert(((window as any).__mcpAutoExecScheduled || 0) > 0, 'Call 2 must mark __mcpAutoExecScheduled while in auto-exec delay');

    // Wait 1200ms (past Call 1 baseDelay=1000ms) while Call 2 is still in its 1400ms auto-exec delay and Call 3 is streaming.
    await sleep(1200);
    assert(
      page.sentMessages.length === 0,
      `Must not submit while Call 2 is in auto-exec delay / Call 3 streaming, got ${page.sentMessages.length} sends`,
    );

    // Finish streaming Call 3; reduce delay so Call 3 executes promptly
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecuteDelay: 0 },
    }));
    await automationService.updateAutomationStateOnWindow();
    pre.textContent = [
      '{"type":"function_call_start","name":"run_shell","call_id":1}',
      '{"type":"parameter","key":"command","value":"step-1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"run_shell","call_id":2}',
      '{"type":"parameter","key":"command","value":"step-2"}',
      '{"type":"function_call_end","call_id":2}',
      '{"type":"function_call_start","name":"run_shell","call_id":3}',
      '{"type":"parameter","key":"command","value":"step-3"}',
      '{"type":"function_call_end","call_id":3}',
    ].join('\n');
    renderFunctionCall(pre, { current: false });

    const submitDeadline = Date.now() + 6000;
    while (Date.now() < submitDeadline && page.sentMessages.length === 0) {
      await sleep(100);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined auto-submit, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('out:step-1'), `Combined submit missing step-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('out:step-2'), `Combined submit missing step-2: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('out:step-3'), `Combined submit missing step-3: ${page.sentMessages[0]}`);

    // Confirm no stray follow-up submit happens
    await sleep(1200);
    assert(page.sentMessages.length === 1, `Expected no second stray submit, got ${page.sentMessages.length}`);
    void adapter;
  });

  // Test 15: Coalesced submit defers while Gemini Stop button is visible, then submits all results together after Stop clears
  await runTest('Coalesced auto-submit defers while Gemini Stop control is visible until generation finishes', async () => {
    window.__setMockPath('/app/chat-stop-defer');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    page.setStop(true);
    assert(adapter.isGenerating() === true, 'GeminiAdapter.isGenerating() must be true while Stop control is visible');

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">res-1</function_result>' },
      }),
    );
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">res-2</function_result>' },
      }),
    );

    // Wait well past baseDelay (1000ms) + settleDelayMs (800ms) while Stop is still visible
    await sleep(2200);
    assert(page.sentMessages.length === 0, `Must defer submit while Stop is visible, got ${page.sentMessages.length}`);
    assert(!(page.editor.textContent || '').includes('res-1'), 'Chips must not flush into editor while Stop is visible');

    // Call 3 finishes just before Stop clears
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '3', functionName: 'run_shell', result: '<function_result call_id="3">res-3</function_result>' },
      }),
    );
    await sleep(100);
    page.setStop(false);
    assert(adapter.isGenerating() === false, 'GeminiAdapter.isGenerating() must be false after Stop clears');

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 submit after Stop cleared, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('res-1'), 'Missing res-1');
    assert(page.sentMessages[0].includes('res-2'), 'Missing res-2');
    assert(page.sentMessages[0].includes('res-3'), 'Missing res-3');
  });

  // Test 16: Late result arriving during handleAutoSubmit settleDelayMs preempts in-flight submit; transient Stop mid-settle reschedules without stranding
  await runTest('Late result during handleAutoSubmit settleDelayMs preempts stale submit and Stop mid-settle reschedules cleanly', async () => {
    // Subcase A: late result preempts in-flight handleAutoSubmit during its 800ms settle delay
    {
      window.__setMockPath('/app/chat-preempt-settle');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">first</function_result>' },
        }),
      );

      // At 1300ms: baseDelay (1000ms) elapsed, handleAutoSubmit is mid-settle (800ms -> would submit at ~1800ms)
      await sleep(1300);
      assert(page.sentMessages.length === 0, 'Should still be in settleDelayMs at 1300ms');

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">second</function_result>' },
        }),
      );

      // At +700ms (total 2000ms): original gen=1 submit would have fired at ~1800ms, must be preempted!
      await sleep(700);
      assert(page.sentMessages.length === 0, `Stale in-flight submit must be preempted, got ${page.sentMessages.length} sends`);

      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 combined submit after preemption, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('first') && page.sentMessages[0].includes('second'), `Combined submit must include both results: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase B: Stop button reappears mid-settle without any second tool call -> defers, then still submits once Stop clears
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/chat-stop-mid-settle');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '10', functionName: 'run_shell', result: '<function_result call_id="10">solo</function_result>' },
        }),
      );

      await sleep(1300);
      page.setStop(true);
      await sleep(900);
      assert(page.sentMessages.length === 0, 'Must defer when Stop reappears during settleDelayMs');

      page.setStop(false);
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Solo result must not be stranded after Stop clears, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('solo'), `Expected solo result in submit: ${page.sentMessages[0]}`);
      void adapter;
    }
  });

  // Test 17 (P1): User editing draft or navigating while waiting for Stop to clear must NOT auto-send
  await runTest('User draft edit or navigation while waiting for Stop cancels auto-submit instead of sending edited draft', async () => {
    // Subcase A: User types draft while Stop is visible, then Stop clears (and even a sibling Call 2 arrives)
    {
      window.__setMockPath('/app/chat-stop-user-edit');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      page.setStop(true);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">res-edit-1</function_result>' },
        }),
      );
      await sleep(150);

      // User edits draft while waiting for Stop to clear
      page.editor.textContent = 'Hold on, let me add extra context';
      page.editor.dispatchEvent(new Event('input', { bubbles: true }));

      await sleep(250);
      page.setStop(false);

      // Wait past baseDelay + settleDelayMs
      await sleep(2200);
      assert(page.sentMessages.length === 0, `Edited user draft must never be auto-sent, got ${page.sentMessages.length} sends`);
      assert(
        page.editor.textContent === 'Hold on, let me add extra context',
        `Chips must not be flushed over user-edited draft, got: ${page.editor.textContent}`,
      );

      // A sibling Call 2 arriving while the user-edited draft is still in the editor must also not send it
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">res-edit-2</function_result>' },
        }),
      );
      await sleep(2200);
      assert(page.sentMessages.length === 0, `Sibling call must not auto-send existing user-edited draft, got ${page.sentMessages.length} sends`);

      // Once the user manually sends (clearing the editor), subsequent turns auto-submit normally
      page.btn.click();
      assert(page.sentMessages.length === 1, 'Manual send should succeed');
      await sleep(100);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '3', functionName: 'run_shell', result: '<function_result call_id="3">next-turn-ok</function_result>' },
        }),
      );
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && page.sentMessages.length < 2) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 2, `Next turn after manual send should auto-submit normally, got ${page.sentMessages.length}`);
      assert(page.sentMessages[1].includes('next-turn-ok'), `Expected next-turn-ok in second send: ${page.sentMessages[1]}`);
      void adapter;
    }

    // Subcase B: User navigates to another chat while waiting for Stop to clear
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/chat-stop-nav-a');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      page.setStop(true);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '4', functionName: 'run_shell', result: '<function_result call_id="4">nav-res</function_result>' },
        }),
      );
      await sleep(150);
      window.__setMockPath('/app/chat-stop-nav-b');
      page.setStop(false);

      await sleep(2200);
      assert(page.sentMessages.length === 0, `Must not auto-submit into new conversation after navigation, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('nav-res'), 'Chips must not flush into new conversation');
      void adapter;
    }
  });

  // Test 18 (P2): Delayed Send button + newer result preemption must not cause both old & new submits to exit
  await runTest('Delayed Send button during preemption does not cause old and new submits to both exit', async () => {
    window.__setMockPath('/app/chat-delayed-send-preempt');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Keep the Send button disabled until explicitly released (simulating late composer readiness)
    let releaseSendButton = false;
    const keepDisabled = () => {
      if (!releaseSendButton) {
        page.btn.disabled = true;
        page.btn.setAttribute('aria-disabled', 'true');
      }
    };
    page.editor.addEventListener('input', keepDisabled);
    keepDisabled();

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">delayed-1</function_result>' },
      }),
    );

    // Wait until gen=1 has entered submitForm, flushed chip 1, and is polling for the delayed Send button
    const flushDeadline = Date.now() + 3000;
    while (Date.now() < flushDeadline && !(page.editor.textContent || '').includes('delayed-1')) {
      await sleep(50);
    }
    assert((page.editor.textContent || '').includes('delayed-1'), 'Gen 1 should have flushed chip 1 and be waiting on delayed Send button');

    // Preempt with Call 2 while gen=1 is still polling for the delayed Send button
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">delayed-2</function_result>' },
      }),
    );

    // Release the Send button 2200ms later (after gen=2 has started its submitForm wait)
    setTimeout(() => {
      releaseSendButton = true;
      page.btn.disabled = false;
      page.btn.removeAttribute('aria-disabled');
    }, 2200);

    const submitDeadline = Date.now() + 5500;
    while (Date.now() < submitDeadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined send once delayed Send button appears, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('delayed-1'), `Combined send missing delayed-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('delayed-2'), `Combined send missing delayed-2: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 19 (P2): 60s hard cap must never bypass an actively running result insertion
  await runTest('60s hard cap does not bypass an actively running auto-insert for a second result', async () => {
    window.__setMockPath('/app/chat-60s-cap-insert');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Call 1 finishes and inserts immediately
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">cap-res-1</function_result>' },
      }),
    );
    await sleep(150);

    // Simulate a batch that has already been deferred past the 60s hard cap
    (automationService as any).submitDeferStart = Date.now() - 65000;

    // Give Call 2 a 1.3s autoInsertDelay so it is actively inserting right across Call 1's 1000ms check + 800ms settle
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsertDelay: 1.3 },
    }));
    await automationService.updateAutomationStateOnWindow();

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">cap-res-2</function_result>' },
      }),
    );

    // While Call 2 is still in its 1.3s autoInsertDelay (past Call 1's 1000ms timer & >60s cap), must NOT submit yet
    await sleep(1100);
    assert(page.sentMessages.length === 0, `60s hard cap must not submit while Call 2 is still inserting, got ${page.sentMessages.length} sends`);

    // Wait for Call 2 to finish inserting and combined auto-submit to fire
    const deadline = Date.now() + 4500;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined send after Call 2 finished inserting, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('cap-res-1'), `Combined send missing cap-res-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('cap-res-2'), `Combined send missing cap-res-2: ${page.sentMessages[0]}`);
    void adapter;
  });


  // Test 20 (Round-2 P1): Editing composer during the 300ms settle window after chip expansion must abort submit
  await runTest('User edit during 300ms post-chip-flush settle aborts auto-submit instead of sending edited draft', async () => {
    window.__setMockPath('/app/chat-flush-300ms-edit');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Wait for flushBeforeSubmit to expand the chip into the editor, then immediately simulate a user edit
    // inside the 300ms settle window before submitForm proceeds to click Send.
    let editedDuringSettle = false;
    page.editor.addEventListener('input', () => {
      if (!editedDuringSettle && (page.editor.textContent || '').includes('flush-300ms-res-1')) {
        editedDuringSettle = true;
        setTimeout(() => {
          page.editor.textContent = (page.editor.textContent || '') + '\nUser extra note during 300ms';
          page.editor.dispatchEvent(new Event('input', { bubbles: true }));
        }, 80);
      }
    });

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">flush-300ms-res-1</function_result>' },
      }),
    );

    await sleep(2800);
    assert(editedDuringSettle, 'Test setup error: chip flush never occurred');
    assert(page.sentMessages.length === 0, `Draft edited during 300ms chip flush settle must not be auto-sent, got ${page.sentMessages.length} sends`);
    assert((page.editor.textContent || '').includes('User extra note during 300ms'), 'User edit must remain intact in editor');

    // A sibling result arriving while the edited draft is still present must also not auto-send it
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">flush-300ms-res-2</function_result>' },
      }),
    );
    await sleep(2200);
    assert(page.sentMessages.length === 0, `Sibling call must not auto-send post-flush edited draft, got ${page.sentMessages.length} sends`);
    void adapter;
  });

  // Test 21 (Round-2 P1): Cancelled result from Conversation A must never leak into Conversation B
  await runTest('Cancelled result in conversation A does not leak into conversation B auto-submit', async () => {
    // Subcase A: Conversation A cancels after navigation, then Conversation B receives a result
    {
      window.__setMockPath('/app/chat-leak-a1');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      page.setStop(true);
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">chat-A-secret</function_result>' },
        }),
      );
      await sleep(150);

      // Switch to Conversation B and let Conversation A timer observe navigation and cancel
      window.__setMockPath('/app/chat-leak-b1');
      page.setStop(false);
      await sleep(1400);
      assert(page.sentMessages.length === 0, 'Conversation A result must not send in Conversation B');

      // Now Conversation B receives its own result -> must send ONLY Conversation B result
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">chat-B-only</function_result>' },
        }),
      );
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 send in Conversation B, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('chat-B-only'), `Expected chat-B-only in send: ${page.sentMessages[0]}`);
      assert(!page.sentMessages[0].includes('chat-A-secret'), `Conversation A cancelled result leaked into Conversation B: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase B: Conversation B receives a result immediately after switching (before A timer fires)
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app/chat-leak-a2');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      await automationService.initialize();

      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">chat-A-early</function_result>' },
        }),
      );
      await sleep(150);
      window.__setMockPath('/app/chat-leak-b2');

      // Result B arrives right away before A timer fires
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">chat-B-early</function_result>' },
        }),
      );
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 send in Conversation B (early switch), got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('chat-B-early'), `Expected chat-B-early: ${page.sentMessages[0]}`);
      assert(!page.sentMessages[0].includes('chat-A-early'), `Conversation A result leaked on early switch: ${page.sentMessages[0]}`);
      void adapter;
    }
  });

  // Test 22 (Round-2 P2): Snapshots must not be persisted while automation is off and block the next turn
  await runTest('Tool results while automation is disabled do not leave stale snapshot blocking next turn', async () => {
    window.__setMockPath('/app/chat-automation-off-snapshot');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Turn autoInsert & autoSubmit OFF while editor contains an old draft
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: false, autoSubmit: false },
    }));
    await automationService.updateAutomationStateOnWindow();
    page.editor.textContent = 'Draft while automation is off';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));

    // Result 1 arrives while automation is disabled -> must NOT save a lingering snapshot
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">off-res-1</function_result>' },
      }),
    );
    await sleep(200);

    // Also test autoInsert=true, autoSubmit=false
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: false },
    }));
    await automationService.updateAutomationStateOnWindow();
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">off-res-2</function_result>' },
      }),
    );
    await sleep(200);

    // User manually clears/sends the draft (so editor text differs from when automation was off) and re-enables automation
    inputChips.teardown();
    page.editor.textContent = '';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true },
    }));
    await automationService.updateAutomationStateOnWindow();

    // Next turn result must auto-submit normally instead of being blocked by a stale snapshot
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '3', functionName: 'run_shell', result: '<function_result call_id="3">next-turn-after-off</function_result>' },
      }),
    );
    const deadline = Date.now() + 3500;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 auto-submit after re-enabling automation, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('next-turn-after-off'), `Missing next-turn-after-off: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 23 (Round-2 P2): Past 60s hard cap, actively executing second tool must still defer submit until it finishes
  await runTest('60s hard cap still waits for an actively executing second tool before auto-submitting', async () => {
    window.__setMockPath('/app/chat-60s-cap-running');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    await automationService.initialize();

    // Simulate Call 2 card currently executing in the DOM (.exec-running + __mcpExecPending)
    const runningBlock = document.createElement('div');
    runningBlock.className = 'function-block exec-running';
    runningBlock.setAttribute('data-block-id', 'block-running-2');
    document.body.appendChild(runningBlock);
    (window as any).__mcpExecPending = 1;

    // Call 1 finishes and inserts
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', functionName: 'run_shell', result: '<function_result call_id="1">long-exec-res-1</function_result>' },
      }),
    );
    await sleep(150);

    // Fast-forward batch deferral past the 60s hard cap
    (automationService as any).submitDeferStart = Date.now() - 65000;

    // Wait well past Call 1 baseDelay (1000ms) + settleDelay (800ms) while Call 2 is still executing
    await sleep(2200);
    assert(page.sentMessages.length === 0, `60s cap must not submit while Call 2 is actively executing, got ${page.sentMessages.length} sends`);

    // Call 2 finishes executing and dispatches its result
    runningBlock.classList.replace('exec-running', 'exec-success');
    (window as any).__mcpExecPending = 0;
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', functionName: 'run_shell', result: '<function_result call_id="2">long-exec-res-2</function_result>' },
      }),
    );

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 combined send once Call 2 finishes executing, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('long-exec-res-1'), `Combined send missing long-exec-res-1: ${page.sentMessages[0]}`);
    assert(page.sentMessages[0].includes('long-exec-res-2'), `Combined send missing long-exec-res-2: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 24 (Round-3 P1): Tool started in Gemini conversation A must not auto-send into conversation B after switching mid-execution
  await runTest('Tool started in Gemini conversation A does not auto-send result into conversation B', async () => {
    window.__setMockPath('/app/chat-exec-switch-a');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    await automationService.initialize();

    // Arm Conversation A via real prompt submission
    page.editor.textContent = 'Run tool in chat A';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    let resolveToolA!: (val: string) => void;
    let toolACalled = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () => new Promise<string>(resolve => {
        toolACalled = true;
        resolveToolA = resolve;
      }),
    };

    const respA = document.createElement('model-response');
    const preA = makeJsonlPre('exec-a-1', 'run_shell', 71, 'echo from-chat-a');
    respA.appendChild(preA);
    document.body.appendChild(respA);
    assert(renderFunctionCall(preA, { current: false }), 'Card A must render');

    // Wait until auto-execute has actually invoked mcpClient.callTool in Conversation A
    const startDeadline = Date.now() + 2500;
    while (Date.now() < startDeadline && !toolACalled) {
      await sleep(50);
    }
    assert(toolACalled, 'Tool A should have started executing in Conversation A');

    // User switches to Conversation B while Tool A is still running
    window.__setMockPath('/app/chat-exec-switch-b');
    window.dispatchEvent(new Event('popstate'));

    // Now Tool A resolves
    resolveToolA('CHAT_A_INFLIGHT_RESULT');
    await sleep(2200);

    assert(page.sentMessages.length === 0, `Tool started in chat A must never auto-submit into chat B, got ${page.sentMessages.length} sends`);
    assert(!(page.editor.textContent || '').includes('CHAT_A_INFLIGHT_RESULT'), 'Chat A result must not be inserted into chat B editor');
    void adapter;
  });

  // Test 25 (Round-3 P2): First-turn formal ID allocation (/app -> /app/<id>) during autoInsertDelay or execution must not drop result
  await runTest('Gemini first-turn formal ID allocation (/app -> /app/<id>) preserves completed tool result', async () => {
    window.__setMockPath('/app');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsertDelay: 0.45 },
    }));
    await automationService.initialize();
    await automationService.updateAutomationStateOnWindow();

    // Arm first turn on /app
    page.editor.textContent = 'First turn on /app';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    let toolResolved = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        await sleep(80);
        toolResolved = true;
        return 'GEMINI_FIRST_TURN_ID_OK';
      },
    };

    const resp = document.createElement('model-response');
    const pre = makeJsonlPre('first-turn-1', 'run_shell', 72, 'echo first-turn');
    resp.appendChild(pre);
    document.body.appendChild(resp);
    assert(renderFunctionCall(pre, { current: false }), 'First-turn card must render');

    // Wait for tool execution to finish on /app, then allocate formal chat ID during autoInsertDelay
    const resolveDeadline = Date.now() + 2500;
    while (Date.now() < resolveDeadline && !toolResolved) {
      await sleep(40);
    }
    assert(toolResolved, 'First-turn tool should have completed on /app');
    await sleep(120);
    window.__setMockPath('/app/formal-chat-id-777');
    window.dispatchEvent(new Event('popstate'));

    const sendDeadline = Date.now() + 4500;
    while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 1, `Expected 1 auto-submit after /app -> /app/<id> formal ID allocation, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('GEMINI_FIRST_TURN_ID_OK'), `Missing GEMINI_FIRST_TURN_ID_OK: ${page.sentMessages[0]}`);
    void adapter;
  });

  // Test 26 (Round-4 P1): Actively opening an existing chat from /app must cancel /app tool delivery (unlike platform ID allocation)
  await runTest('Actively opening an existing chat from /app while a tool is running cancels old result delivery', async () => {
    // Subcase A: User clicks an in-page conversation link / history.pushState from /app -> /app/existing-1
    {
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      page.editor.textContent = 'Start task in new chat';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let toolStarted = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          toolStarted = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('newchat-open-old-1', 'run_shell', 91, 'echo from-new-chat');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'New chat card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !toolStarted) {
        await sleep(40);
      }
      assert(toolStarted, 'Tool should have started in /app');

      // User clicks sidebar link to open an existing chat
      const historyLink = document.createElement('a');
      historyLink.href = '/app/existing-1';
      historyLink.textContent = 'Existing chat 1';
      historyLink.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/app/existing-1');
      });
      document.body.appendChild(historyLink);
      historyLink.click();

      resolveTool('NEW_CHAT_SHOULD_NOT_SEND_INTO_EXISTING');
      await sleep(1800);
      assert(page.sentMessages.length === 0, `Old /app result must not be auto-sent into /app/existing-1 via link click, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('NEW_CHAT_SHOULD_NOT_SEND_INTO_EXISTING'), 'Old result must not pollute existing chat editor');
      void adapter;
    }

    // Subcase B: Route switches /app -> /app/existing-2 via popstate and existing chat DOM replaces /app turn
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      page.editor.textContent = 'Another task in /app';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let toolStarted = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          toolStarted = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('newchat-open-old-2', 'run_shell', 92, 'echo from-new-chat-2');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card 2 must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !toolStarted) {
        await sleep(40);
      }
      assert(toolStarted, 'Tool 2 should start on /app');

      // Simulate popstate + DOM replacement to existing chat (even if popstate fires right before DOM swap)
      window.__setMockPath('/app/existing-2');
      window.dispatchEvent(new Event('popstate'));
      resp.remove();
      const histTurn = document.createElement('model-response');
      const histPre = makeJsonlPre('hist-existing-2', 'run_shell', 93, 'echo historical-in-existing-2');
      histTurn.appendChild(histPre);
      document.body.appendChild(histTurn);
      renderFunctionCall(histPre, { current: false });

      resolveTool('DOM_SWAP_SHOULD_NOT_SEND');
      await sleep(1800);
      assert(page.sentMessages.length === 0, `Old /app result must not be auto-sent after existing chat DOM swap, got ${page.sentMessages.length}`);
      void adapter;
    }
  });

  // Test 27 (Round-4 P1): Normal first-turn ID allocation (/app -> /app/<id>) must NOT clear draft edit protection
  await runTest('First-turn formal ID allocation (/app -> /app/<id>) preserves user draft edit protection', async () => {
    window.__setMockPath('/app');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    await automationService.initialize();

    // User submits first turn on /app
    page.editor.textContent = 'Run two tools';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    const resp = document.createElement('model-response');
    const pre = makeJsonlPre('draft-prot-1', 'run_shell', 94, 'echo one');
    resp.appendChild(pre);
    document.body.appendChild(resp);
    assert(renderFunctionCall(pre, { current: false }), 'Card must render on /app');

    page.setStop(true);
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '94', functionName: 'run_shell', result: '<function_result call_id="94">draft-prot-res-1</function_result>' },
      }),
    );
    await sleep(150);

    // User edits draft while waiting on Stop -> triggers draft protection
    page.editor.textContent = 'User edited draft on /app';
    page.editor.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(150);
    page.setStop(false);
    await sleep(1100);
    assert(page.sentMessages.length === 0, 'Edited draft on /app must not auto-send');

    // Now platform allocates formal ID /app/formal-draft-999 while user draft is still in editor
    window.__setMockPath('/app/formal-draft-999');
    window.dispatchEvent(new Event('popstate'));
    await sleep(100);

    // Second result arrives after formal ID allocation -> draft protection MUST STILL HOLD!
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '95', functionName: 'run_shell', result: '<function_result call_id="95">draft-prot-res-2</function_result>' },
      }),
    );
    await sleep(2000);
    assert(page.sentMessages.length === 0, `Formal ID allocation must not unlock user draft protection, got ${page.sentMessages.length} sends`);
    assert(page.editor.textContent === 'User edited draft on /app', `User draft must remain untouched, got: ${page.editor.textContent}`);

    // Once user manually submits (clearing editor), next turn resumes normal auto-submit
    page.btn.click();
    assert(page.sentMessages.length === 1, 'Manual send should succeed');
    await sleep(100);
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '96', functionName: 'run_shell', result: '<function_result call_id="96">after-manual-ok</function_result>' },
      }),
    );
    const deadline = Date.now() + 3500;
    while (Date.now() < deadline && page.sentMessages.length < 2) {
      await sleep(80);
    }
    assert(page.sentMessages.length === 2, `Next turn after manual send should auto-submit, got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('after-manual-ok'), `Missing after-manual-ok: ${page.sentMessages[1]}`);
    void adapter;
  });

  // Test 28 (Round-4 P2): In-page link navigation A -> B -> A without popstate must still invalidate old tool execution
  await runTest('In-page link round trip A -> B -> A without popstate detects conversation switch', async () => {
    window.__setMockPath('/app/chat-roundtrip-a');
    const page = mountGeminiDom();
    const adapter = setupGeminiAdapter();
    initializeGeminiTurnGate();
    resetGeminiTurnGateForTests();
    await automationService.initialize();

    page.editor.textContent = 'Run tool in A';
    page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    page.editor.textContent = '';

    let resolveToolA!: (v: string) => void;
    let started = false;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () => new Promise<string>(resolve => {
        started = true;
        resolveToolA = resolve;
      }),
    };

    const respA = document.createElement('model-response');
    const preA = makeJsonlPre('roundtrip-a-1', 'run_shell', 97, 'echo chat-a');
    respA.appendChild(preA);
    document.body.appendChild(respA);
    assert(renderFunctionCall(preA, { current: false }), 'Card A must render');

    const startDeadline = Date.now() + 2500;
    while (Date.now() < startDeadline && !started) {
      await sleep(40);
    }
    assert(started, 'Tool A must start');

    // Click in-page links A -> B -> A (no popstate dispatched!)
    const linkToB = document.createElement('a');
    linkToB.href = '/app/chat-roundtrip-b';
    linkToB.addEventListener('click', e => {
      e.preventDefault();
      window.__setMockPath('/app/chat-roundtrip-b');
    });
    const linkToA = document.createElement('a');
    linkToA.href = '/app/chat-roundtrip-a';
    linkToA.addEventListener('click', e => {
      e.preventDefault();
      window.__setMockPath('/app/chat-roundtrip-a');
    });
    document.body.append(linkToB, linkToA);

    linkToB.click();
    linkToA.click();

    resolveToolA('ROUNDTRIP_ABA_LEAK');
    await sleep(1800);
    assert(page.sentMessages.length === 0, `A -> B -> A via in-page links must cancel auto-submit, got ${page.sentMessages.length} sends`);
    assert(!(page.editor.textContent || '').includes('ROUNDTRIP_ABA_LEAK'), 'A -> B -> A must not insert stale result back into editor');
    void adapter;
  });

  // Test 29 (Bug 1 regression): Page-initiated history.pushState first-turn ID allocation preserves result, while button-clicked pushState cancels it
  await runTest('First-turn formal ID allocation via history.pushState preserves result while button-clicked pushState cancels it', async () => {
    // Subcase A: Page framework asynchronously calls history.pushState during tool execution / autoInsertDelay
    {
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.35 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();
      page.editor.textContent = 'First turn via pushState';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_PUSHSTATE_FIRST_TURN_OK';
        },
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('first-turn-pushstate-1', 'run_shell', 98, 'echo pushstate-ok');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'First-turn pushState card must render');
      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'First-turn tool should resolve on /app');
      await sleep(80);
      window.history.pushState({}, '', '/app/formal-pushstate-888');
      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 auto-submit after history.pushState first-turn ID allocation, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_PUSHSTATE_FIRST_TURN_OK'), `Missing GEMINI_PUSHSTATE_FIRST_TURN_OK: ${page.sentMessages[0]}`);
      void adapter;
    }
    // Subcase B: User clicks a non-nav button that synchronously calls history.pushState to switch chats -> must cancel old result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();
      page.editor.textContent = 'Start task then click non-nav switch button';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('pushstate-btn-cancel-1', 'run_shell', 99, 'echo cancel-me');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before button pushState');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start on /app');
      const switchBtn = document.createElement('button');
      switchBtn.textContent = 'Open existing chat';
      switchBtn.addEventListener('click', () => {
        window.history.pushState({}, '', '/app/existing-pushstate-2');
      });
      document.body.appendChild(switchBtn);
      switchBtn.click();
      resolveTool('BUTTON_PUSHSTATE_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Button-clicked pushState must cancel old /app result, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('BUTTON_PUSHSTATE_SHOULD_CANCEL'), 'Cancelled result must not enter editor');
      void adapter;
    }
    // Subcase C: Button click calls event.stopPropagation() then synchronously calls history.pushState -> must cancel old result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();
      page.editor.textContent = 'Start task then click stopPropagation pushState button';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('pushstate-stop-prop-cancel-1', 'run_shell', 100, 'echo cancel-stop-prop');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before stopPropagation pushState');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start on /app before stopPropagation click');
      const switchBtn = document.createElement('button');
      switchBtn.textContent = 'Open existing chat (stopPropagation)';
      switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.history.pushState({}, '', '/app/existing-stop-prop-3');
      });
      document.body.appendChild(switchBtn);
      switchBtn.click();
      resolveTool('STOP_PROP_PUSHSTATE_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `stopPropagation + pushState must cancel old /app result, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('STOP_PROP_PUSHSTATE_SHOULD_CANCEL'), 'stopPropagation cancelled result must not enter editor');
      void adapter;
    }
    // Subcase D: Simulate Chrome Isolated World where Main World pushState bypasses wrapHistoryMethod while stopPropagation blocks onClickBubble
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();
      page.editor.textContent = 'Start task then simulate Main World pushState with stopPropagation';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('pushstate-isolated-stop-prop-1', 'run_shell', 101, 'echo cancel-isolated-stop-prop');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before isolated-world stopPropagation pushState');
      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start on /app before isolated-world stopPropagation click');
      const switchBtn = document.createElement('button');
      switchBtn.textContent = 'Open existing chat (Main World + stopPropagation)';
      switchBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.__setMockPath('/app/existing-isolated-stop-prop-4');
      });
      document.body.appendChild(switchBtn);
      switchBtn.click();
      resolveTool('ISOLATED_STOP_PROP_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Isolated-world stopPropagation route change must cancel old /app result, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('ISOLATED_STOP_PROP_SHOULD_CANCEL'), 'Isolated-world stopPropagation cancelled result must not enter editor');
      void adapter;
    }
    // Subcase E: Non-nav button with stopPropagation that does NOT change route must clean up activeClickState so later platform pushState still preserves first-turn result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.35 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();
      page.editor.textContent = 'First turn with unrelated stopPropagation button click before platform pushState';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';
      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_STOP_PROP_NO_NAV_PRESERVED';
        },
      };
      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('stop-prop-no-nav-1', 'run_shell', 102, 'echo preserve-after-no-nav');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Card must render before unrelated stopPropagation click');
      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'First-turn tool should resolve on /app');
      const nonNavBtn = document.createElement('button');
      nonNavBtn.textContent = 'Toggle panel';
      nonNavBtn.addEventListener('click', (e) => {
        e.stopPropagation();
      });
      document.body.appendChild(nonNavBtn);
      nonNavBtn.click();
      await sleep(80);
      window.history.pushState({}, '', '/app/formal-after-non-nav-stop-prop-5');
      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expected 1 auto-submit after unrelated stopPropagation click + platform pushState, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_STOP_PROP_NO_NAV_PRESERVED'), `Missing GEMINI_STOP_PROP_NO_NAV_PRESERVED: ${page.sentMessages[0]}`);
      void adapter;
    }
  });

  // Test 30: Expanding Gemini sidebar before or after first-turn migration (URL unchanged) must not cancel tool result delivery
  await runTest('Expanding Gemini sidebar before or after first-turn migration preserves tool result while opening a sidebar chat cancels it', async () => {
    // Subcase A: After /app -> /app/<id> migration, clicking sidebar toggle inside <nav> (URL unchanged) preserves auto-submit
    {
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.4 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const nav = document.createElement('nav');
      const expandBtn = document.createElement('button');
      expandBtn.setAttribute('aria-label', 'Main menu');
      expandBtn.setAttribute('aria-expanded', 'false');
      expandBtn.textContent = 'Menu';
      expandBtn.addEventListener('click', () => {
        expandBtn.setAttribute('aria-expanded', 'true');
      });
      nav.appendChild(expandBtn);
      document.body.appendChild(nav);

      page.editor.textContent = 'Run tool then expand sidebar after migration';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_SIDEBAR_POST_MIGRATE_OK';
        },
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-post-migrate-1', 'run_shell', 103, 'echo sidebar-post');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Post-migrate sidebar card must render');

      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'Tool should complete on /app');

      // Platform allocates formal ID, then user expands sidebar while URL stays on the same chat
      window.history.pushState({}, '', '/app/formal-sidebar-post-1');
      await sleep(50);
      expandBtn.click();

      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expanding sidebar after migration must keep 1 auto-submit, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_SIDEBAR_POST_MIGRATE_OK'), `Missing GEMINI_SIDEBAR_POST_MIGRATE_OK: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase B: Clicking sidebar toggle inside <aside> BEFORE /app -> /app/<id> migration (URL unchanged) preserves auto-submit
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsertDelay: 0.4 },
      }));
      await automationService.initialize();
      await automationService.updateAutomationStateOnWindow();

      const aside = document.createElement('aside');
      const expandBtn = document.createElement('button');
      expandBtn.setAttribute('aria-label', 'Expand sidebar');
      expandBtn.textContent = 'Expand';
      expandBtn.addEventListener('click', (event) => {
        event.stopPropagation();
      });
      aside.appendChild(expandBtn);
      document.body.appendChild(aside);

      page.editor.textContent = 'Run tool and expand sidebar before migration';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let toolResolved = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          await sleep(80);
          toolResolved = true;
          return 'GEMINI_SIDEBAR_PRE_MIGRATE_OK';
        },
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-pre-migrate-1', 'run_shell', 104, 'echo sidebar-pre');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Pre-migrate sidebar card must render');

      const resolveDeadline = Date.now() + 2500;
      while (Date.now() < resolveDeadline && !toolResolved) {
        await sleep(40);
      }
      assert(toolResolved, 'Tool should complete on /app before sidebar click');

      // User expands sidebar with stopPropagation (URL unchanged), while platform allocates formal ID in the same turn via microtask
      expandBtn.click();
      queueMicrotask(() => window.history.pushState({}, '', '/app/formal-sidebar-pre-2'));

      const sendDeadline = Date.now() + 4500;
      while (Date.now() < sendDeadline && page.sentMessages.length === 0) {
        await sleep(80);
      }
      assert(page.sentMessages.length === 1, `Expanding sidebar before migration must keep 1 auto-submit, got ${page.sentMessages.length}`);
      assert(page.sentMessages[0].includes('GEMINI_SIDEBAR_PRE_MIGRATE_OK'), `Missing GEMINI_SIDEBAR_PRE_MIGRATE_OK: ${page.sentMessages[0]}`);
      void adapter;
    }

    // Subcase C: Clicking a genuine history conversation item inside <aside> that switches route cancels stale result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      const aside = document.createElement('aside');
      const histItem = document.createElement('button');
      histItem.setAttribute('role', 'listitem');
      histItem.setAttribute('data-test-id', 'conversation-old-9');
      histItem.textContent = 'Old chat';
      histItem.addEventListener('click', () => {
        window.history.pushState({}, '', '/app/existing-from-sidebar-9');
      });
      aside.appendChild(histItem);
      document.body.appendChild(aside);

      page.editor.textContent = 'Run tool then click sidebar history item';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-hist-switch-1', 'run_shell', 105, 'echo cancel-sidebar-hist');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Sidebar history switch card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start before clicking sidebar history item');

      histItem.click();
      resolveTool('SIDEBAR_HISTORY_SWITCH_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Clicking sidebar history chat must cancel stale submit, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('SIDEBAR_HISTORY_SWITCH_SHOULD_CANCEL'), 'Cancelled result must not enter editor');
      void adapter;
    }

    // Subcase D: Clicking a history conversation button whose aria-label/test-id/aria-pressed looks like a sidebar toggle must still cancel stale result
    {
      inputChips.teardown();
      automationService.cleanup();
      window.__setMockPath('/app');
      const page = mountGeminiDom();
      const adapter = setupGeminiAdapter();
      initializeGeminiTurnGate();
      resetGeminiTurnGateForTests();
      await automationService.initialize();

      const aside = document.createElement('aside');
      const histItem = document.createElement('button');
      histItem.setAttribute('role', 'listitem');
      histItem.setAttribute('data-test-id', 'side-nav-conversation-10');
      histItem.setAttribute('aria-label', 'Expand sidebar');
      histItem.setAttribute('aria-pressed', 'false');
      histItem.setAttribute('aria-controls', 'chat-panel');
      histItem.textContent = 'Expand sidebar';
      histItem.addEventListener('click', (event) => {
        event.stopPropagation();
        window.history.pushState({}, '', '/app/existing-toggle-titled-chat-10');
      });
      aside.appendChild(histItem);
      document.body.appendChild(aside);

      page.editor.textContent = 'Run tool then click toggle-titled sidebar history item';
      page.editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      page.editor.textContent = '';

      let resolveTool!: (v: string) => void;
      let started = false;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: () => new Promise<string>(resolve => {
          started = true;
          resolveTool = resolve;
        }),
      };

      const resp = document.createElement('model-response');
      const pre = makeJsonlPre('sidebar-hist-toggle-title-1', 'run_shell', 106, 'echo cancel-toggle-titled-hist');
      resp.appendChild(pre);
      document.body.appendChild(resp);
      assert(renderFunctionCall(pre, { current: false }), 'Toggle-titled sidebar history card must render');

      const startDeadline = Date.now() + 2500;
      while (Date.now() < startDeadline && !started) {
        await sleep(40);
      }
      assert(started, 'Tool should start before clicking toggle-titled sidebar history item');

      histItem.click();
      resolveTool('TOGGLE_TITLED_HISTORY_SWITCH_SHOULD_CANCEL');
      await sleep(1600);
      assert(page.sentMessages.length === 0, `Clicking toggle-titled sidebar history chat must cancel stale submit, got ${page.sentMessages.length}`);
      assert(!(page.editor.textContent || '').includes('TOGGLE_TITLED_HISTORY_SWITCH_SHOULD_CANCEL'), 'Cancelled toggle-titled result must not enter editor');
      void adapter;
    }
  });

  // Test 31: Locale-agnostic send detection (mat-icon + DOM readiness diff), Quill <p> split & /app -> /app/<id> migration
  await runTest('Gemini submitForm supports mat-icon, DOM readiness diff, Quill <p> split and /app migration', async () => {
    for (const mode of ['mat-icon', 'dom-diff'] as const) {
      inputChips.teardown();
      window.__setMockPath('/app');
      document.body.innerHTML = '';
      resetGeminiTurnGateForTests();
      const outer = Object.assign(document.createElement('div'), { className: 'input-area-container' });
      const leading = Object.assign(document.createElement('div'), { className: 'leading-actions-wrapper' });
      const micBtn = Object.assign(document.createElement('button'), { type: 'button' });
      micBtn.setAttribute('aria-label', '音声入力 (^⇧D)');
      Object.assign(micBtn.style, { width: '36px', height: '36px', display: 'inline-block' });
      leading.appendChild(micBtn);
      const field = Object.assign(document.createElement('div'), { className: 'text-input-field' });
      const editor = Object.assign(document.createElement('div'), { className: 'ql-editor textarea new-input-ui' });
      editor.setAttribute('contenteditable', 'true');
      Object.assign(editor.style, { width: '300px', height: '40px', display: 'block' });
      editor.appendChild(document.createElement('p'));
      field.appendChild(editor);
      const trailing = Object.assign(document.createElement('div'), { className: 'send-button-container' });
      const sendBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'mdc-icon-button', disabled: true });
      Object.assign(sendBtn.style, { width: '36px', height: '36px', display: 'inline-block' });
      if (mode === 'mat-icon') {
        const icon = document.createElement('mat-icon');
        icon.setAttribute('fonticon', 'send');
        sendBtn.appendChild(icon);
      } else {
        sendBtn.setAttribute('aria-label', 'Envoyer');
      }
      trailing.appendChild(sendBtn);
      outer.append(leading, field, trailing);
      document.body.appendChild(outer);
      notifyGeminiSubmission(editor);
      const sent: string[] = [];
      editor.addEventListener('input', () => {
        if ((editor.textContent || '').trim()) sendBtn.disabled = false;
        setTimeout(() => {
          window.__setMockPath('/app/migrated-123');
          const lines = (editor.textContent || '').split('\n').filter(Boolean);
          editor.innerHTML = '';
          for (const line of lines) { const p = document.createElement('p'); p.textContent = line; editor.appendChild(p); }
        }, 50);
      }, { once: true });
      sendBtn.addEventListener('click', () => sent.push(editor.textContent || ''));
      const adapter = setupGeminiAdapter();
      await adapter.insertText('<function_result call_id="41">\nLine A\nLine B\n</function_result>', { source: 'tool-result' });
      assert(await adapter.submitForm() === true, `Expected submitForm to succeed (${mode})`);
      assert(sent.length === 1 && sent[0].includes('Line A'), `Expected 1 sent message (${mode})`);
    }
  });

  // Test 32: Gemini dark code-block surface on a light page applies theme-dark to cards
  await runTest('Gemini dark code-block on light page applies theme-dark to function-block', async () => {
    document.body.innerHTML = '';
    document.body.className = 'light-theme';
    const codeBlock = Object.assign(document.createElement('div'), { className: 'code-block' });
    codeBlock.style.setProperty('--gem-sys-color--surface', '#131314');
    const pre = document.createElement('pre');
    pre.textContent = '{"type":"function_call_start","name":"webcodex.list_projects","call_id":1}\n{"type":"function_call_end","call_id":1}';
    codeBlock.appendChild(pre);
    document.body.appendChild(codeBlock);
    renderedFunctionBlocks.clear();
    processedElements.delete(pre);
    renderFunctionCall(pre, new Map(), true);
    const card = codeBlock.querySelector('.function-block') as HTMLElement | null;
    assert(card !== null && card.classList.contains('theme-dark'), `Expected theme-dark on Gemini dark code-block, got: ${card?.className}`);
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
