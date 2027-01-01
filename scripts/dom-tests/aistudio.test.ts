// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  __getAistudioGateStateForTests,
  __resetAistudioTurnGateForTests,
  beginUserSubmission,
  findAistudioSendButton,
  getAistudioPlaygroundTurnSessionId,
  getAistudioProvenance,
  initializeAistudioTurnGate,
  isAistudioSendButtonEnabled,
  isSameAistudioConversation,
  registerAistudioInvocation,
  claimAistudioAutomaticInvocation,
  isAistudioDeliveryAuthorized,
  isAistudioTurnDeferred,
} from '@src/render_prescript/src/provenance/aistudioTurnGate';
import {
  isFirstTurnIdMigration,
  isSameConversationHref,
} from '@src/render_prescript/src/provenance/conversationRoute';
import { renderFunctionResult } from '@src/render_prescript/src/renderer/functionResult';
import { renderFunctionCall } from '@src/render_prescript/src/renderer/functionBlock';
import { checkForUnprocessedFunctionCalls } from '@src/render_prescript/src/observer/mutationObserver';
import {
  generateContentSignature,
  getPreviousExecution,
  storeExecutedFunction,
} from '@src/render_prescript/src/mcpexecute/storage';
import { inputChips, isChipSubmitEnter } from '@src/services/input-chips';
import { AIStudioAdapter, findChatInputElement, isElementVisible } from '@src/plugins/adapters/aistudio.adapter';
import { automationService } from '@src/services/automation.service';
import { useUIStore } from '@src/stores/ui.store';
import { useToolStore } from '@src/stores/tool.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { useConnectionStore } from '@src/stores/connection.store';
import { contextBridge } from '@src/core/context-bridge';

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

const makeTrustedEvent = <T extends Event>(event: T): T => {
  (event as any).__simTrusted = true;
  return event;
};

interface MockPage {
  ta: HTMLTextAreaElement;
  runBtn: HTMLButtonElement;
  sessionContent: HTMLDivElement;
  sentMessages: string[];
  setBusy: (busy: boolean) => void;
  appendUserTurn: (id: string, text: string, withComments?: boolean) => HTMLElement;
  appendModelTurn: (id: string, text: string, thought?: boolean) => { turn: HTMLElement; block: HTMLElement };
}

function mountAistudioDom(): MockPage {
  document.body.innerHTML = '';
  const sessionContent = document.createElement('div');
  sessionContent.className = 'chat-session-content';
  document.body.appendChild(sessionContent);

  const footer = document.createElement('footer');
  footer.className = 'ng-star-inserted';
  const promptBox = document.createElement('ms-prompt-box');
  const boxContainer = document.createElement('div');
  boxContainer.className = 'mat-mdc-tooltip-trigger prompt-box-container';

  const textareaRow = document.createElement('div');
  textareaRow.className = 'textarea-row ng-star-inserted';
  const textWrapper = document.createElement('div');
  textWrapper.className = 'text-wrapper ng-pristine';
  const ta = document.createElement('textarea');
  ta.className = 'cdk-textarea-autosize textarea';
  ta.setAttribute('aria-label', 'Enter a prompt');
  ta.setAttribute('placeholder', 'Start typing a prompt to see what our models can do');
  textWrapper.appendChild(ta);
  textareaRow.appendChild(textWrapper);

  const buttonsRow = document.createElement('div');
  buttonsRow.className = 'buttons-row';
  const btnWrapper = document.createElement('div');
  btnWrapper.className = 'button-wrapper panel-controls-trailing';
  const msRun = document.createElement('ms-run-button');
  msRun.className = 'composer-send-button';
  const runBtn = document.createElement('button');
  runBtn.type = 'submit';
  runBtn.className = 'mat-mdc-tooltip-trigger ctrl-enter-submits ms-button-primary';
  runBtn.textContent = 'Run  Ctrl  keyboard_return';
  runBtn.setAttribute('aria-disabled', 'true');
  msRun.appendChild(runBtn);
  btnWrapper.appendChild(msRun);
  buttonsRow.appendChild(btnWrapper);

  boxContainer.append(textareaRow, buttonsRow);
  promptBox.appendChild(boxContainer);
  footer.appendChild(promptBox);
  document.body.appendChild(footer);

  let isBusy = false;
  const sentMessages: string[] = [];

  const syncRunState = () => {
    if (isBusy) {
      runBtn.textContent = 'Stop';
      runBtn.setAttribute('aria-label', 'Stop');
      runBtn.removeAttribute('aria-disabled');
    } else {
      runBtn.textContent = 'Run  Ctrl  keyboard_return';
      runBtn.removeAttribute('aria-label');
      if (ta.value.trim()) runBtn.removeAttribute('aria-disabled');
      else runBtn.setAttribute('aria-disabled', 'true');
    }
  };

  ta.addEventListener('input', syncRunState);
  runBtn.addEventListener('click', () => {
    if (isBusy || runBtn.getAttribute('aria-disabled') === 'true') return;
    sentMessages.push(ta.value);
    ta.value = '';
    syncRunState();
  });

  const appendUserTurn = (id: string, text: string, withComments = false): HTMLElement => {
    const host = document.createElement('ms-chat-turn');
    host.id = id;
    const turn = document.createElement('div');
    turn.className = 'virtual-scroll-container user-prompt-container';
    turn.setAttribute('data-turn-role', 'User');
    const chunk = document.createElement('ms-text-chunk');
    if (withComments) chunk.appendChild(document.createComment('ng-container'));
    const inner = document.createElement('div');
    inner.textContent = text;
    chunk.appendChild(inner);
    if (withComments) chunk.appendChild(document.createComment('ng-end'));
    turn.appendChild(chunk);
    host.appendChild(turn);
    sessionContent.appendChild(host);
    return turn;
  };

  const appendModelTurn = (id: string, text: string, thought = false) => {
    const host = document.createElement('ms-chat-turn');
    host.id = id;
    if (thought) host.className = 'text-chunk-host thought-activity-host';
    const turn = document.createElement('div');
    turn.className = 'virtual-scroll-container model-prompt-container';
    turn.setAttribute('data-turn-role', 'Model');
    const chunk = document.createElement('ms-text-chunk');
    const block = document.createElement('div');
    block.className = 'function-block';
    block.textContent = text;
    chunk.appendChild(block);
    turn.appendChild(chunk);
    host.appendChild(turn);
    sessionContent.appendChild(host);
    return { turn, block };
  };

  return {
    ta,
    runBtn,
    sessionContent,
    sentMessages,
    setBusy: (b: boolean) => {
      isBusy = b;
      syncRunState();
    },
    appendUserTurn,
    appendModelTurn,
  };
}

function setupStoresAndAdapter(): AIStudioAdapter {
  const adapter = new AIStudioAdapter();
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
    availableTools: [
      { name: 'list_projects', description: 'List projects', schema: '{}' },
      { name: 'work_on_project', description: 'Work on project', schema: '{}' },
    ],
    enabledTools: new Set(['list_projects', 'work_on_project']),
  }));
  const activeRegistration = {
    plugin: adapter,
    instance: adapter,
    status: 'active',
  };
  useAdapterStore.setState(state => ({
    ...state,
    activeAdapterName: adapter.name,
    lastAdapterError: null,
    getActiveAdapter: () => activeRegistration,
  }) as any);
  return adapter;
}

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    inputChips.teardown();
    automationService.cleanup();
    __resetAistudioTurnGateForTests();
    await fn();
    results.push({ name, pass: true });
  } catch (err: any) {
    results.push({ name, pass: false, error: err?.stack || String(err) });
  } finally {
    inputChips.teardown();
    automationService.cleanup();
    __resetAistudioTurnGateForTests();
  }
}

async function main() {
  window.__setMockHost('aistudio.google.com');
  const realDateNow = Date.now;
  let timeOffset = 0;
  Date.now = () => realDateNow() + timeOffset;

  const sampleInstructions = `[SuperAssistant tools — call by emitting a fenced code block:]\n<system>\nHOW TO CALL A TOOL\n\`\`\`jsonl\n{"type": "function_call_start", "name": "get_tool_schema", "call_id": 1}\n{"type": "function_call_end", "call_id": 1}\n\`\`\`\n</system>`;

  // Test 1: Run button click + instructions chip + collapsed newlines + >15s Thinking delay + Thoughts turn + Answer turn
  await runTest('Run click + instructions chip + 20s thinking + Thoughts/Answer turns', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    assert(findAistudioSendButton(page.ta) === page.runBtn, 'findAistudioSendButton should find real Run button');
    assert(!isAistudioSendButtonEnabled(page.runBtn), 'Run button should start disabled (aria-disabled=true)');

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = '请用 list_projects 列出可用项目';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    assert(isAistudioSendButtonEnabled(page.runBtn), 'Run button should become enabled after typing');

    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(450);

    assert(page.sentMessages.length === 1, `Expected 1 merged send, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('请用 list_projects 列出可用项目'), 'Sent message should include user draft');
    assert(page.sentMessages[0].includes('[SuperAssistant tools'), 'Sent message should include MCP instructions');
    assert(!page.sentMessages[0].includes('\n\n\n\n'), 'Should not produce quadruple newlines');

    const userTurn = page.appendUserTurn(
      'turn-745F08F6',
      page.sentMessages[0].replace(/\n\n/g, '\n'),
      true,
    );
    const chunk = userTurn.querySelector<HTMLElement>('ms-text-chunk')!;
    const renderedOk = renderFunctionResult(chunk, { current: false });
    assert(renderedOk, 'System message should fold into MCP SuperAssistant context card');
    chunk.appendChild(document.createComment('angular-after'));
    await sleep(20);

    window.__setMockPath('/prompts/1iRAwKVQJRLBPZ1Jx7RGYt72Fpb9LjubM');
    await sleep(20);

    timeOffset += 20000;
    page.appendModelTurn('turn-THOUGHTS-1', 'Checking Project Availability...', true);
    const { block } = page.appendModelTurn('turn-MODEL-1', 'get_tool_schema');

    const prov = getAistudioProvenance(block);
    assert(prov !== null, `Expected valid provenance after 20s thinking, state=${JSON.stringify(__getAistudioGateStateForTests())}`);
    assert(prov!.userTurnId === 'id:turn-745F08F6', `Unexpected userTurnId: ${prov!.userTurnId}`);
    assert(prov!.turnId === 'id:turn-MODEL-1', `Unexpected turnId: ${prov!.turnId}`);
  });

  // Test 2: Ctrl+Enter + plain Enter stays newline in ctrl-enter-submits mode + URL changes BEFORE user turn mounts + Markdown <hr>
  await runTest('Ctrl+Enter + plain Enter newline + URL before user turn + Markdown hr', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = '请用 list_projects 列出可用项目';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));

    page.ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await sleep(50);
    assert(page.sentMessages.length === 0, 'Plain Enter must not submit in ctrl-enter-submits mode');

    page.ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true })));
    await sleep(450);
    assert(page.sentMessages.length === 1, `Expected 1 Ctrl+Enter send, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('[SuperAssistant tools'), 'Ctrl+Enter must include instructions');

    window.__setMockPath('/prompts/1abcDEF999');
    window.dispatchEvent(new Event('popstate'));
    await sleep(20);

    const formattedWithoutHr = page.sentMessages[0].replace(/\n---\n/g, '\n');
    page.appendUserTurn('turn-USER-CTRL', formattedWithoutHr, true);
    await sleep(20);

    timeOffset += 25000;
    const { block } = page.appendModelTurn('turn-MODEL-CTRL', 'get_tool_schema');
    const prov = getAistudioProvenance(block);
    assert(prov !== null, `Expected valid provenance after Ctrl+Enter + early URL change, state=${JSON.stringify(__getAistudioGateStateForTests())}`);
    assert(prov!.conversation.endsWith('/prompts/1abcDEF999'), `Expected migrated conversation, got ${prov!.conversation}`);
  });

  // Test 3: Two consecutive tool rounds + Stop->Run deferred submit + Tool result rendered BEFORE & AFTER turn validation
  await runTest('Two consecutive tool rounds + Stop->Run deferred auto-submit + both Tool result render orders', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/1roundTest');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    page.ta.value = '请用 list_projects 列出可用项目';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    assert(page.sentMessages.length === 1, 'Initial prompt sent');
    page.appendUserTurn('turn-U1', '请用 list_projects 列出可用项目');
    await sleep(20);

    const { block: m1Block } = page.appendModelTurn('turn-M1', 'list_projects');
    const prov1 = getAistudioProvenance(m1Block);
    assert(prov1 !== null, 'Round 1 model turn provenance valid');
    const inv1 = claimAistudioAutomaticInvocation(prov1, '1');
    assert(!!inv1 && registerAistudioInvocation(prov1, '1', inv1), 'Round 1 invocation registered');

    page.setBusy(true);
    const result1 = '<function_result call_id="1">\n{"projects":[{"id":"proj-42"}]}\n</function_result>';
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: result1,
        callId: '1',
        functionName: 'list_projects',
        skipAutoInsertCheck: false,
        provenance: prov1,
        invocationId: inv1,
      },
    }));

    await sleep(2300);
    assert(page.sentMessages.length === 1, 'Must NOT click Stop button while busy');
    assert(page.ta.value.includes('proj-42'), 'Tool result 1 should be flushed into textarea waiting for Run');

    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.setBusy(false);
    await sleep(400);
    assert(page.sentMessages.length === 2, `Expected deferred auto-submit to send result 1 once, got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('proj-42'), 'Sent message 2 should contain result 1');

    // ORDER A: Tool result card rendered BEFORE Round 2 provenance check
    const u2Turn = page.appendUserTurn('turn-U2', page.sentMessages[1]);
    const u2Chunk = u2Turn.querySelector<HTMLElement>('ms-text-chunk')!;
    assert(renderFunctionResult(u2Chunk, { current: false }), 'Tool result 1 folded into Tool result card');
    await sleep(20);

    const { block: m2Block } = page.appendModelTurn('turn-M2', 'work_on_project');
    const prov2 = getAistudioProvenance(m2Block);
    assert(prov2 !== null && prov2.userTurnId === 'id:turn-U2', `Round 2 (Order A) provenance failed: ${JSON.stringify(__getAistudioGateStateForTests())}`);
    const inv2 = claimAistudioAutomaticInvocation(prov2, '2');
    assert(!!inv2 && registerAistudioInvocation(prov2, '2', inv2), 'Round 2 invocation registered');

    const result2 = '<function_result call_id="2">\n{"status":"opened proj-42"}\n</function_result>';
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: result2,
        callId: '2',
        functionName: 'work_on_project',
        skipAutoInsertCheck: false,
        provenance: prov2,
        invocationId: inv2,
      },
    }));
    await sleep(2400);
    assert(page.sentMessages.length === 3, `Expected Round 2 result auto-sent once, got ${page.sentMessages.length}`);
    assert(page.sentMessages[2].includes('opened proj-42'), 'Sent message 3 should contain result 2');

    // ORDER B: Provenance check runs BEFORE Tool result card is rendered
    const u3Turn = page.appendUserTurn('turn-U3', page.sentMessages[2]);
    const { block: m3Block } = page.appendModelTurn('turn-M3', 'list_projects');
    const prov3 = getAistudioProvenance(m3Block);
    assert(prov3 !== null && prov3.userTurnId === 'id:turn-U3', 'Round 3 (Order B, before card fold) provenance should pass');
    const u3Chunk = u3Turn.querySelector<HTMLElement>('ms-text-chunk')!;
    assert(renderFunctionResult(u3Chunk, { current: false }), 'Tool result 2 folded after provenance check');
    assert(getAistudioProvenance(m3Block)?.turnId === 'id:turn-M3', 'Provenance stays valid after card fold');
  });

  // Test 4: Historical conversation replay & unrelated archived turn rejection
  await runTest('Historical conversation replay and unrelated user turn stay blocked', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/1historical');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    page.appendUserTurn('turn-OLD-U1', 'old prompt');
    const { block: oldModelBlock } = page.appendModelTurn('turn-OLD-M1', 'list_projects');
    initializeAistudioTurnGate();
    await automationService.initialize();

    assert(getAistudioProvenance(oldModelBlock) === null, 'Historical card must have null provenance');

    page.ta.value = 'real new prompt';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    page.appendUserTurn('turn-ARCHIVED-U', 'completely unrelated archived message');
    const { block: archivedModelBlock } = page.appendModelTurn('turn-ARCHIVED-M', 'list_projects');
    await sleep(20);
    assert(getAistudioProvenance(archivedModelBlock) === null, 'Unrelated user turn must fail closed');
  });

  // Test 5: Cancel deferred submit on user edit
  await runTest('Cancel pending deferred submit on user edit and navigation', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/1cancelTest');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    page.ta.value = 'start task';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    page.appendUserTurn('turn-CU1', 'start task');
    await sleep(20);
    const { block } = page.appendModelTurn('turn-CM1', 'list_projects');
    const prov = getAistudioProvenance(block)!;
    const inv = claimAistudioAutomaticInvocation(prov, '1')!;
    registerAistudioInvocation(prov, '1', inv);

    page.setBusy(true);
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: '<function_result call_id="1">\n{"ok":true}\n</function_result>',
        callId: '1',
        functionName: 'list_projects',
        skipAutoInsertCheck: false,
        provenance: prov,
        invocationId: inv,
      },
    }));
    await sleep(2300);
    assert(page.sentMessages.length === 1, 'Deferred submit should be waiting while busy');

    page.ta.value += ' user edit';
    page.ta.dispatchEvent(makeTrustedEvent(new Event('input', { bubbles: true })));
    page.setBusy(false);
    await sleep(400);
    assert(page.sentMessages.length === 1, 'Edited draft must NOT be auto-submitted');
  });

  // Test 5b: Cancel pending deferred submit on conversation navigation and disabling autoSubmit
  await runTest('Cancel pending deferred submit on navigation and autoSubmit toggle off', async () => {
    for (const mode of ['nav', 'toggle'] as const) {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      window.__setMockPath(`/prompts/1cancel_${mode}`);
      const page = mountAistudioDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      await automationService.initialize();

      page.ta.value = `start ${mode}`;
      page.ta.dispatchEvent(new Event('input', { bubbles: true }));
      page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      page.appendUserTurn(`turn-U-${mode}`, `start ${mode}`);
      await sleep(20);
      const { block } = page.appendModelTurn(`turn-M-${mode}`, 'list_projects');
      const prov = getAistudioProvenance(block)!;
      const inv = claimAistudioAutomaticInvocation(prov, '1')!;
      registerAistudioInvocation(prov, '1', inv);

      page.setBusy(true);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
        detail: {
          result: `<function_result call_id="1">\n{"mode":"${mode}"}\n</function_result>`,
          callId: '1',
          functionName: 'list_projects',
          skipAutoInsertCheck: false,
          provenance: prov,
          invocationId: inv,
        },
      }));
      await sleep(2300);
      assert(page.sentMessages.length === 1, `Deferred submit waiting (${mode})`);

      if (mode === 'nav') {
        window.__setMockPath('/prompts/1otherChat');
        window.dispatchEvent(new Event('popstate'));
      } else {
        useUIStore.setState(state => ({
          ...state,
          preferences: { ...state.preferences, autoSubmit: false },
        }));
      }
      page.setBusy(false);
      await sleep(400);
      assert(page.sentMessages.length === 1, `Must NOT send after ${mode}`);
    }
  });

  // Test 6: Gemini / non-AI-Studio Enter rule preserved + macOS Cmd+Enter support on AI Studio
  await runTest('isChipSubmitEnter keeps plain-Enter rule for Gemini/other hosts', async () => {
    const plainEnter = { isTrusted: true, key: 'Enter', ctrlKey: false, shiftKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 13 };
    const ctrlEnter = { ...plainEnter, ctrlKey: true };
    const metaEnter = { ...plainEnter, metaKey: true };
    const ctrlMetaEnter = { ...plainEnter, ctrlKey: true, metaKey: true };
    const shiftEnter = { ...plainEnter, shiftKey: true };
    assert(isChipSubmitEnter(plainEnter) === true, 'Plain Enter accepted by default');
    assert(isChipSubmitEnter(ctrlEnter) === false, 'Ctrl+Enter rejected for Gemini/default hosts');
    assert(isChipSubmitEnter(metaEnter) === false, 'Cmd+Enter rejected for Gemini/default hosts');
    assert(isChipSubmitEnter(ctrlEnter, { allowCtrl: true }) === true, 'Ctrl+Enter accepted when allowCtrl=true');
    assert(isChipSubmitEnter(metaEnter, { allowCtrl: true }) === true, 'Cmd+Enter accepted when allowCtrl=true');
    assert(isChipSubmitEnter(ctrlMetaEnter, { allowCtrl: true }) === false, 'Dual Ctrl+Cmd+Enter rejected even when allowCtrl=true');
    assert(isChipSubmitEnter(shiftEnter, { allowCtrl: true }) === false, 'Shift+Enter always rejected');
    assert(isAistudioDeliveryAuthorized(null) === false, 'Null provenance rejected on AI Studio');

    // Verify macOS Cmd+Enter flushes chip and submits in AI Studio ctrl-enter-submits mode
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = 'cmd enter macos test';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await sleep(250);
    assert(page.sentMessages.length === 0, 'Plain Enter must stay newline in ctrl-enter-submits mode');

    page.ta.dispatchEvent(
      makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })),
    );
    await sleep(450);
    assert(page.sentMessages.length === 1, `Expected 1 Cmd+Enter send on AI Studio, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('[SuperAssistant tools'), 'Cmd+Enter send should include instructions');
  });

  // Test 7: Plain Enter still submits when ctrl-enter-submits class is absent
  await runTest('AI Studio plain Enter still submits when ctrl-enter-submits class is absent', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioDom();
    page.runBtn.classList.remove('ctrl-enter-submits');
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = 'enter submit mode test';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.ta.dispatchEvent(makeTrustedEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    await sleep(450);
    assert(page.sentMessages.length === 1, `Expected 1 plain-Enter send when ctrl-enter-submits absent, got ${page.sentMessages.length}`);
    assert(page.sentMessages[0].includes('[SuperAssistant tools'), 'Plain-Enter send should include instructions');
  });

  // Test 8: Stale localStorage history on /prompts/new_chat must NOT block first-turn get_tool_schema auto-execution
  await runTest('Stale /prompts/new_chat localStorage history does not block get_tool_schema auto-execute', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    const params = { names: ['webcodex.list_projects'] };
    const sig = generateContentSignature('get_tool_schema', params);
    const key = `get_tool_schema:1:${sig}`;
    localStorage.setItem(
      'mcp_url_based_function_history',
      JSON.stringify({
        'https://aistudio.google.com/prompts/new_chat': {
          [key]: { functionName: 'get_tool_schema', callId: '1', contentSignature: sig, executedAt: Date.now(), params },
        },
      }),
    );

    assert(getPreviousExecution('get_tool_schema', '1', sig) === null, 'getPreviousExecution must ignore shared /prompts/new_chat bucket');
    storeExecutedFunction('get_tool_schema', '1', params, sig);

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = '请用 list_projects 列出可用项目';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(450);
    assert(page.sentMessages.length === 1, 'Initial prompt sent');
    page.appendUserTurn('turn-U-NEWCHAT', page.sentMessages[0]);
    await sleep(20);

    let toolCalls = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string) => {
        toolCalls++;
        return `{"schema":"${name}"}`;
      },
    };

    const host = document.createElement('ms-chat-turn');
    host.id = 'turn-M-NEWCHAT';
    const turn = document.createElement('div');
    turn.setAttribute('data-turn-role', 'Model');
    const pre = document.createElement('pre');
    pre.textContent = [
      '{"type":"function_call_start","name":"get_tool_schema","call_id":1}',
      '{"type":"parameter","key":"names","value":["webcodex.list_projects"]}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');
    turn.appendChild(pre);
    host.appendChild(turn);
    page.sessionContent.appendChild(host);

    const rendered = renderFunctionCall(pre, { current: false });
    assert(rendered, 'renderFunctionCall should render get_tool_schema card');
    await sleep(900);
    assert(toolCalls === 1, `Expected get_tool_schema to auto-execute once despite stale new_chat history, got ${toolCalls}`);
  });

  // Test 9: URL migrates /prompts/new_chat -> /prompts/<id> BETWEEN autoInsert and autoSubmit
  await runTest('First-send URL migration between autoInsert and autoSubmit still submits tool result once', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = '请用 list_projects 列出可用项目';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(450);
    assert(page.sentMessages.length === 1, 'Prompt sent on new_chat');

    page.appendUserTurn('turn-U-MIG', page.sentMessages[0]);
    await sleep(20);
    const { block } = page.appendModelTurn('turn-M-MIG', 'get_tool_schema');
    const prov = getAistudioProvenance(block);
    assert(prov !== null, 'Model turn admitted on new_chat');
    const inv = claimAistudioAutomaticInvocation(prov, '1');
    assert(!!inv && registerAistudioInvocation(prov, '1', inv), 'Invocation registered');

    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: '<function_result call_id="1">\n{"schema":"list_projects_schema"}\n</function_result>',
        callId: '1',
        functionName: 'get_tool_schema',
        skipAutoInsertCheck: false,
        provenance: prov,
        invocationId: inv,
      },
    }));

    await sleep(300);
    window.__setMockPath('/prompts/1bhPgvQR5cvY_EES6JLegiIjDvX3K-v8m');
    window.dispatchEvent(new Event('popstate'));

    await sleep(2400);
    assert(page.sentMessages.length === 2, `Expected tool result to auto-submit after first-send URL migration, got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('list_projects_schema'), 'Submitted message should contain tool result');
  });

  // Test 10 (Round-4): Playground cross-page A -> B -> A link round trip & chip pruning across conversations
  await runTest('AI Studio Playground detects A -> B -> A link navigation and prunes stale tool-result chips across chats', async () => {
    // Subcase A: In-page link A -> B -> A without popstate invalidates active Playground turn & delivery
    {
      timeOffset = 0;
      window.__setMockPath('/prompts/pg-aba-a');
      const page = mountAistudioDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();
      await automationService.initialize();

      page.ta.value = 'Run tool in Playground A';
      page.ta.dispatchEvent(new Event('input', { bubbles: true }));
      page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      page.appendUserTurn('turn-U-ABA', 'Run tool in Playground A');
      await sleep(20);
      const { block } = page.appendModelTurn('turn-M-ABA', 'list_projects');
      const prov = getAistudioProvenance(block)!;
      const inv = claimAistudioAutomaticInvocation(prov, '1')!;
      registerAistudioInvocation(prov, '1', inv);

      const toB = document.createElement('a');
      toB.href = '/prompts/pg-aba-b';
      toB.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/prompts/pg-aba-b');
      });
      const toA = document.createElement('a');
      toA.href = '/prompts/pg-aba-a';
      toA.addEventListener('click', e => {
        e.preventDefault();
        window.__setMockPath('/prompts/pg-aba-a');
      });
      document.body.append(toB, toA);
      toB.click();
      toA.click();

      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
        detail: {
          result: '<function_result call_id="1">PG_ABA_LEAK</function_result>',
          callId: '1',
          functionName: 'list_projects',
          skipAutoInsertCheck: false,
          provenance: prov,
          invocationId: inv,
        },
      }));
      await sleep(1600);
      assert(page.sentMessages.length === 1, `Playground A -> B -> A must cancel delivery, got ${page.sentMessages.length} sends`);
      assert(!page.ta.value.includes('PG_ABA_LEAK'), 'Stale result must not be inserted into textarea after A -> B -> A');
    }

    // Subcase B: Tool-result chip captured in Playground chat A must not flush into Playground chat B
    {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      window.__setMockPath('/prompts/pg-chip-a');
      const page = mountAistudioDom();
      const adapter = setupStoresAndAdapter();
      initializeAistudioTurnGate();

      await adapter.insertText('<function_result call_id="9">PG_CHAT_A_CHIP</function_result>', { source: 'tool-result' });
      window.__setMockPath('/prompts/pg-chip-b');
      window.dispatchEvent(new Event('popstate'));

      page.ta.value = 'Fresh prompt in chat B';
      page.ta.dispatchEvent(new Event('input', { bubbles: true }));
      page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await sleep(450);
      assert(page.sentMessages.length === 1, 'Prompt in chat B should send once');
      assert(!page.sentMessages[0].includes('PG_CHAT_A_CHIP'), `Chat A chip leaked into Chat B: ${page.sentMessages[0]}`);
    }
  });

  await runTest('A fast and a slow tool return once in one AI Studio message and both outputs are visible when expanded', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/result-pair');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    page.ta.value = 'Run two tools in one response';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    page.appendUserTurn('tool-pair-user', page.sentMessages[0]);

    let releaseSlow!: () => void;
    const slow = new Promise<void>(resolve => { releaseSlow = resolve; });
    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string) => {
        calls.push(name);
        if (name === 'list_projects') return 'MCP-FAST';
        await slow;
        return 'MCP-SLOW';
      },
    };
    const { block } = page.appendModelTurn('tool-pair-model', '');
    const pre = document.createElement('pre');
    pre.textContent = [
      '{"type":"function_call_start","name":"list_projects","call_id":81}',
      '{"type":"parameter","key":"filter","value":"fast"}',
      '{"type":"function_call_end","call_id":81}',
      '{"type":"function_call_start","name":"work_on_project","call_id":82}',
      '{"type":"parameter","key":"project","value":"slow"}',
      '{"type":"function_call_end","call_id":82}',
    ].join('\n');
    block.replaceWith(pre);
    assert(renderFunctionCall(pre, { current: false }), 'Both tool cards should render');
    try {
      const deadline = Date.now() + 4000;
      while (calls.length < 2 && Date.now() < deadline) await sleep(40);
      assert(calls.join(',') === 'list_projects,work_on_project', 'Both tools must execute once: ' + calls);
      await sleep(2000);
      assert(page.sentMessages.length === 1, 'No partial result message while slow tool is pending');
    } finally {
      releaseSlow();
    }

    const deadline = Date.now() + 6000;
    while (page.sentMessages.length < 2 && Date.now() < deadline) await sleep(40);
    assert(page.sentMessages.length === 2, 'Expected the prompt and one result reply');
    const sent = page.sentMessages[1];
    const tags = [...sent.matchAll(/<function_result call_id="(\d+)">\s*(MCP-\w+)\s*<\/function_result>/g)];
    assert(tags.map(m => m[1] + '=' + m[2]).join(',') === '81=MCP-FAST,82=MCP-SLOW', 'Unexpected sent payload: ' + sent);
    const turn = page.appendUserTurn('tool-pair-result', sent);
    const chunk = turn.querySelector<HTMLElement>('ms-text-chunk')!;
    assert(renderFunctionResult(chunk, { current: false }), 'Result message should fold');
    const toggle = chunk.querySelector<HTMLButtonElement>('.expand-button');
    assert(toggle, 'Missing result expander');
    toggle!.click();
    const panel = chunk.querySelector<HTMLElement>('.expanded .expandable-content')!;
    assert(panel, 'Card must expand on click');
    const animationDeadline = performance.now() + 1500;
    while (getComputedStyle(panel).opacity !== '1' && performance.now() < animationDeadline) await sleep(30);
    assert(getComputedStyle(panel).opacity === '1' && panel.clientHeight > 0, 'Expanded output must be visible');
    const markers = panel.innerText.match(/MCP-(?:FAST|SLOW)/g) || [];
    assert(markers.join(',') === 'MCP-FAST,MCP-SLOW', 'Raw message contained both results; expanded card shows: ' + panel.innerText);
    assert(page.sentMessages.length === 2, 'Expanding must not send a second result message');
  });

  await runTest('Prefixed local meta-tools execute and auto-return on AI Studio Playground without hijacking real server tools or historical cards', async () => {
    const origInit = contextBridge.initialize.bind(contextBridge);
    const origSendMessage = contextBridge.sendMessage.bind(contextBridge);
    const serverCalls: string[] = [];
    const clientCalls: string[] = [];

    (contextBridge as any).initialize = () => {};
    (contextBridge as any).sendMessage = async (target: string, type: string, payload: any) => {
      if (target === 'background' && type === 'mcp:call-tool') {
        serverCalls.push(payload.toolName);
        return { content: [{ type: 'text', text: `SERVER:${payload.toolName}` }] };
      }
      if (target === 'background' && type === 'connection:status-request') {
        return { status: 'connected', isConnected: true };
      }
      return {};
    };
    const { mcpClient } = await import('@src/core/mcp-client');
    await sleep(60); // Let McpClient's one-time requestInitialState() settle before scenarios configure useToolStore.
    const origCallTool = mcpClient.callTool.bind(mcpClient);
    (mcpClient as any).callTool = async (name: string, args: Record<string, unknown>) => {
      clientCalls.push(name);
      return origCallTool(name, args);
    };

    const runScenario = async (opts: {
      path: string;
      autoExecute: boolean;
      autoDiscovery: boolean;
      toolName: string;
      paramsJson: string;
      callId: number;
      manualClick?: boolean;
      availableTools: Array<{ name: string; description: string; schema: string }>;
      enabledTools: string[];
      historical?: boolean;
      expectReply?: boolean;
      autoExecuteDelay?: number;
      manualClickDelayMs?: number;
      remountDuringManualRun?: boolean;
    }) => {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      clientCalls.length = 0;
      serverCalls.length = 0;
      timeOffset = 0;
      window.__setMockPath(opts.path);

      const page = mountAistudioDom();
      setupStoresAndAdapter();
      useConnectionStore.setState({ status: 'connected' });
      useUIStore.setState(state => ({
        ...state,
        preferences: {
          ...state.preferences,
          autoExecute: opts.autoExecute,
          autoDiscovery: opts.autoDiscovery,
          autoInsert: true,
          autoSubmit: true,
          autoExecuteDelay: opts.autoExecuteDelay ?? 0,
          autoInsertDelay: 0,
          autoSubmitDelay: 0,
        },
      }));
      useToolStore.setState(state => ({
        ...state,
        availableTools: opts.availableTools,
        enabledTools: new Set(opts.enabledTools),
      }));

      (window as any).mcpClient = mcpClient;
      initializeAistudioTurnGate();
      await automationService.initialize();

      const buildPre = () => {
        const pre = document.createElement('pre');
        pre.textContent = [
          `{"type":"function_call_start","name":"${opts.toolName}","call_id":${opts.callId}}`,
          opts.paramsJson,
          `{"type":"function_call_end","call_id":${opts.callId}}`,
        ].join('\n');
        return pre;
      };

      let promptCount = 0;
      if (opts.historical) {
        const { block } = page.appendModelTurn(`hist-${opts.callId}`, '');
        const pre = buildPre();
        block.replaceWith(pre);
        assert(renderFunctionCall(pre, { current: false }), 'Historical card should render');
        await sleep(500);
      } else {
        page.ta.value = `Test ${opts.toolName}`;
        page.ta.dispatchEvent(new Event('input', { bubbles: true }));
        page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
        promptCount = page.sentMessages.length;
        page.appendUserTurn(`user-${opts.callId}`, page.sentMessages[0]);
        await sleep(20);

        const { block } = page.appendModelTurn(`model-${opts.callId}`, '');
        const pre = buildPre();
        block.replaceWith(pre);
        assert(renderFunctionCall(pre, { current: false }), `Card ${opts.toolName} should render`);

        if (opts.manualClick) {
          await sleep(opts.manualClickDelayMs ?? 150);
          assert(clientCalls.length === 0, `Manual-run card ${opts.toolName} must not auto-run before click`);
          const btn = document.querySelector<HTMLButtonElement>('.function-block .execute-button');
          assert(btn !== null, 'Manual Run button must exist');
          // Invoke the Run handler directly (manual click; untrusted btn.click() is reserved for automatic dispatch).
          const manualRun = (btn as any).onclick();
          if (opts.remountDuringManualRun) {
            const replacement = buildPre();
            btn!.closest('.function-block')!.remove();
            pre.replaceWith(replacement);
            assert(renderFunctionCall(replacement, { current: false }), 'Remounted call should render');
          }
          await manualRun;
        }
      }

      const expectReply = opts.expectReply ?? true;
      const deadline = Date.now() + (expectReply ? 5500 : 1200);
      while (page.sentMessages.length <= promptCount && Date.now() < deadline) await sleep(40);
      // Observe the live page past the scheduled click before taking the result snapshot.
      if (opts.manualClick && opts.autoExecuteDelay) await sleep((opts.autoExecuteDelay + 0.7) * 1000);
      if (clientCalls.length === 0) await sleep(150);
      return {
        execCount: clientCalls.length,
        serverCalls: [...serverCalls],
        autoReturnCount: page.sentMessages.length - promptCount,
        sentReply: page.sentMessages[promptCount] || '',
      };
    };

    try {
      const baseTools = [
        { name: 'webcodex.run_shell', description: 'Run shell command.', schema: JSON.stringify({ type: 'object', properties: { project: { type: 'string' }, command: { type: 'string' } }, required: ['project', 'command'] }) },
        { name: 'webcodex.read_files', description: 'Read files.', schema: '{}' },
      ];
      const baseEnabled = baseTools.map(t => t.name);

      // 1. Bare get_tool_schema (autoDiscovery ON, autoExecute OFF) -> 1 exec, 1 return, 0 server calls
      const s1 = await runScenario({
        path: '/prompts/meta-1',
        autoExecute: false,
        autoDiscovery: true,
        toolName: 'get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 101,
        availableTools: baseTools,
        enabledTools: baseEnabled,
      });
      assert(s1.execCount === 1 && s1.autoReturnCount === 1 && s1.serverCalls.length === 0, `Scenario 1 failed: ${JSON.stringify(s1)}`);
      assert(s1.sentReply.includes('webcodex.run_shell'), `Scenario 1 missing schema: ${s1.sentReply}`);

      // 2. Prefixed webcodex.get_tool_schema (autoDiscovery ON, autoExecute OFF) -> 1 exec, 1 return, 0 server calls
      const s2 = await runScenario({
        path: '/prompts/meta-2',
        autoExecute: false,
        autoDiscovery: true,
        toolName: 'webcodex.get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 102,
        availableTools: baseTools,
        enabledTools: baseEnabled,
      });
      assert(s2.execCount === 1 && s2.autoReturnCount === 1 && s2.serverCalls.length === 0, `Scenario 2 failed: ${JSON.stringify(s2)}`);
      assert(s2.sentReply.includes('webcodex.run_shell'), `Scenario 2 missing schema: ${s2.sentReply}`);

      // 3. Prefixed mcp__webcodex__tool_lookup (autoExecute ON, autoDiscovery OFF) -> 1 exec, 1 return, 0 server calls
      const s3 = await runScenario({
        path: '/prompts/meta-3',
        autoExecute: true,
        autoDiscovery: false,
        toolName: 'mcp__webcodex__tool_lookup',
        paramsJson: '{"type":"parameter","key":"query","value":"shell"}',
        callId: 103,
        availableTools: baseTools,
        enabledTools: baseEnabled,
      });
      assert(s3.execCount === 1 && s3.autoReturnCount === 1 && s3.serverCalls.length === 0, `Scenario 3 failed: ${JSON.stringify(s3)}`);
      assert(s3.sentReply.includes('webcodex.run_shell'), `Scenario 3 missing lookup result: ${s3.sentReply}`);

      // 4. Prefixed webcodex.get_tool_schema via manual Run click (autoExecute OFF, autoDiscovery OFF) -> 1 exec, 1 return
      const s4 = await runScenario({
        path: '/prompts/meta-4',
        autoExecute: false,
        autoDiscovery: false,
        toolName: 'webcodex.get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 104,
        manualClick: true,
        availableTools: baseTools,
        enabledTools: baseEnabled,
      });
      assert(s4.execCount === 1 && s4.autoReturnCount === 1 && s4.serverCalls.length === 0, `Scenario 4 failed: ${JSON.stringify(s4)}`);

      // 5a. Real advertised server tool `srv.get_tool_schema` (disabled) must NOT auto-execute even with autoExecute+autoDiscovery ON
      const withRealServerTool = [
        ...baseTools,
        { name: 'srv.get_tool_schema', description: 'Real server schema tool.', schema: '{}' },
      ];
      const s5a = await runScenario({
        path: '/prompts/meta-5a',
        autoExecute: true,
        autoDiscovery: true,
        toolName: 'srv.get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 105,
        availableTools: withRealServerTool,
        enabledTools: baseEnabled, // srv.get_tool_schema is disabled
        expectReply: false,
      });
      assert(s5a.execCount === 0 && s5a.autoReturnCount === 0, `Disabled real server tool must stay blocked: ${JSON.stringify(s5a)}`);

      // 5b. Real advertised server tool `srv.get_tool_schema` (enabled, autoExecute OFF, autoDiscovery ON) must NOT bypass autoExecute
      const s5b = await runScenario({
        path: '/prompts/meta-5b',
        autoExecute: false,
        autoDiscovery: true,
        toolName: 'srv.get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 106,
        availableTools: withRealServerTool,
        enabledTools: [...baseEnabled, 'srv.get_tool_schema'],
        expectReply: false,
      });
      assert(s5b.execCount === 0 && s5b.autoReturnCount === 0, `Real server tool must not bypass autoExecute via autoDiscovery: ${JSON.stringify(s5b)}`);

      // 5c. Real advertised server tool `srv.get_tool_schema` (enabled, autoExecute ON) must hit the real server, not local meta-tool
      const s5c = await runScenario({
        path: '/prompts/meta-5c',
        autoExecute: true,
        autoDiscovery: true,
        toolName: 'srv.get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 107,
        availableTools: withRealServerTool,
        enabledTools: [...baseEnabled, 'srv.get_tool_schema'],
      });
      assert(s5c.execCount === 1 && s5c.autoReturnCount === 1, `Enabled real server tool must execute and return once: ${JSON.stringify(s5c)}`);
      assert(s5c.serverCalls.join(',') === 'srv.get_tool_schema', `Real server tool must call server, got: ${JSON.stringify(s5c.serverCalls)}`);
      assert(s5c.sentReply.includes('SERVER:srv.get_tool_schema'), `Expected server payload in reply: ${s5c.sentReply}`);

      // 6. Historical card with webcodex.get_tool_schema must remain blocked
      const s6 = await runScenario({
        path: '/prompts/meta-6',
        autoExecute: true,
        autoDiscovery: true,
        toolName: 'webcodex.get_tool_schema',
        paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
        callId: 108,
        availableTools: baseTools,
        enabledTools: baseEnabled,
        historical: true,
        expectReply: false,
      });
      assert(s6.execCount === 0 && s6.autoReturnCount === 0, `Historical prefixed meta-tool card must stay blocked: ${JSON.stringify(s6)}`);

      // 7. Manual Run at ~200ms during a 1s autoExecuteDelay must cancel pending auto-execute (1 exec, 1 result block — never 2)
      const manualCases = [
        { toolName: 'get_tool_schema', remount: false },
        { toolName: 'webcodex.get_tool_schema', remount: false },
        { toolName: 'webcodex.get_tool_schema', remount: true },
      ];
      for (const [idx, { toolName, remount }] of manualCases.entries()) {
        const s7 = await runScenario({
          path: `/prompts/meta-7-${idx}`,
          autoExecute: true,
          autoDiscovery: true,
          autoExecuteDelay: 1,
          toolName,
          paramsJson: '{"type":"parameter","key":"names","value":["webcodex.run_shell"]}',
          callId: 109 + idx,
          manualClick: true,
          manualClickDelayMs: 200,
          remountDuringManualRun: remount,
          availableTools: baseTools,
          enabledTools: baseEnabled,
        });
        const resultBlockCount = (s7.sentReply.match(/<function_result\b/g) || []).length;
        assert(
          clientCalls.length === 1 && s7.execCount === 1 && s7.autoReturnCount === 1 && resultBlockCount === 1,
          `Manual Run overlap for ${toolName} must run once with 1 result block, got exec=${clientCalls.length}, return=${s7.autoReturnCount}, blocks=${resultBlockCount}`,
        );
      }
    } finally {
      (contextBridge as any).initialize = origInit;
      (contextBridge as any).sendMessage = origSendMessage;
      (mcpClient as any).callTool = origCallTool;
      mcpClient.cleanup();
      delete (window as any).__mcpAvailableToolNames;
    }
  });

  // ==== Late user-turn text regression (Playground /prompts/...): the user bubble can mount empty
  // and receive its text after the model card is already rendered. The card must stay pending,
  // re-derive provenance once the turn binds, execute exactly once, and return one result. Card
  // text arriving via characterData and via child-node insertion must both work.
  const mountLateTurnPage = async (path: string) => {
    window.__setMockPath(path);
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();
    return page;
  };

  const submitPrompt = (page: MockPage, prompt: string) => {
    page.ta.value = prompt;
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  };

  const buildCallPre = (name: string, callId: number, params: string[]) => {
    const pre = document.createElement('pre');
    pre.textContent = [
      `{"type":"function_call_start","name":"${name}","call_id":${callId}}`,
      ...params,
      `{"type":"function_call_end","call_id":${callId}}`,
    ].join('\n');
    return pre;
  };

  const waitFor = async (predicate: () => boolean, timeoutMs: number, _label?: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) await sleep(40);
  };

  // Test 11: text before vs text after the card; both late-fill mechanisms; repeated DOM updates
  await runTest('Late user-turn text (before/characterData/child-node) executes once and auto-returns one result', async () => {
    for (const mode of ['before', 'characterData', 'childNode'] as const) {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      const prompt = `This turn ${mode}`;
      const page = await mountLateTurnPage(`/prompts/late-${mode}`);

      let calls = 0;
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async () => {
          calls++;
          return `LATE_${mode}`;
        },
      };

      submitPrompt(page, prompt);
      assert(page.sentMessages.length === 1, `${mode}: initial prompt sent`);
      const userTurn = page.appendUserTurn(`late-user-${mode}`, mode === 'before' ? prompt : '');
      const { block: modelBlock } = page.appendModelTurn(`late-model-${mode}`, '');
      const pre = buildCallPre('list_projects', 91, ['{"type":"parameter","key":"query","value":"late"}']);
      modelBlock.replaceWith(pre);

      if (mode === 'before') {
        assert(getAistudioProvenance(pre) !== null, 'before: turn bound as soon as the card appears');
      } else {
        assert(getAistudioProvenance(pre) === null, `${mode}: empty user bubble must not authorize the card`);
      }
      assert(renderFunctionCall(pre, { current: false }), `${mode}: card should render`);

      if (mode === 'characterData') {
        userTurn.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = prompt;
      } else if (mode === 'childNode') {
        const chunk = userTurn.querySelector<HTMLElement>('ms-text-chunk')!;
        const textNode = document.createElement('div');
        textNode.textContent = prompt;
        chunk.appendChild(textNode);
        checkForUnprocessedFunctionCalls();
      }

      await waitFor(() => page.sentMessages.length >= 2, 6000);
      assert(calls === 1, `${mode}: expected exactly one execution, got ${calls}`);
      assert(page.sentMessages.length === 2, `${mode}: expected one auto-returned result, got ${page.sentMessages.length} sends`);
      const reply = page.sentMessages[1];
      assert(
        (reply.match(/<function_result\b/g) || []).length === 1,
        `${mode}: reply must contain exactly one tool result: ${reply}`,
      );
      assert(reply.includes('call_id="91"') && reply.includes(`LATE_${mode}`), `${mode}: reply must be this turn's result: ${reply}`);

      // Repeated text changes and rescans must never add executions or sends.
      const chunk = userTurn.querySelector<HTMLElement>('ms-text-chunk')!;
      chunk.querySelector<HTMLElement>('div')!.textContent = `${prompt} `;
      checkForUnprocessedFunctionCalls();
      renderFunctionCall(pre, { current: false });
      chunk.querySelector<HTMLElement>('div')!.textContent = prompt;
      checkForUnprocessedFunctionCalls();
      await sleep(1200);
      assert(calls === 1, `${mode}: repeated updates must not re-execute (calls=${calls})`);
      assert(page.sentMessages.length === 2, `${mode}: repeated updates must not send again`);
    }
  });

  // Test 11b: a late card really waits for its user body. Leaving Auto Execute on is the adjacent
  // positive control; turning only Auto Execute off (Auto Insert/Submit stay on) before the text
  // arrives must leave the tool unrun: no call, no result message, no chip and no draft.
  await runTest('Late user-turn card stays unexecuted and unreturned when Auto Execute is turned off before its text arrives', async () => {
    const chipCount = (): number =>
      document.getElementById('mcp-input-chips-host')?.shadowRoot?.querySelectorAll('.chip').length ?? 0;

    const runCase = async (keepAutoExecuteOn: boolean) => {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      const page = await mountLateTurnPage(
        keepAutoExecuteOn ? '/prompts/late-gate-control' : '/prompts/late-gate-off',
      );
      const calls: string[] = [];
      (window as any).mcpClient = {
        isReady: () => true,
        callTool: async (name: string) => {
          calls.push(name);
          return 'GATE_WAKE_MARK';
        },
      };

      submitPrompt(page, 'Gate wake check');
      assert(page.sentMessages.length === 1, 'Initial prompt should be sent before the tool card');
      const userTurn = page.appendUserTurn('late-gate-user', '');
      const { block } = page.appendModelTurn('late-gate-model', '');
      const pre = buildCallPre('list_projects', 71, ['{"type":"parameter","key":"query","value":"gate"}']);
      block.replaceWith(pre);

      // The card arrives while the user bubble is still empty: prove the gate really holds it,
      // not that it silently treated the card as historical.
      assert(getAistudioProvenance(pre) === null, 'Card must stay unbound while the user body is empty');
      assert(isAistudioTurnDeferred(pre) === true, 'Card must be recognised as genuinely waiting for its user turn');
      assert(renderFunctionCall(pre, { current: false }), 'Card should render while waiting');

      if (!keepAutoExecuteOn) {
        useUIStore.setState(state => ({
          ...state,
          preferences: { ...state.preferences, autoExecute: false, autoInsert: true, autoSubmit: true },
        }));
        await automationService.updateAutomationStateOnWindow();
        const live = (window as any).__mcpAutomationState;
        assert(live?.autoExecute === false, 'Auto Execute must be off at wake time');
        assert(live?.autoInsert === true && live?.autoSubmit === true, 'Auto Insert and Auto Submit must stay on');
      }

      userTurn.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = 'Gate wake check';

      if (keepAutoExecuteOn) {
        await waitFor(() => calls.length >= 1 && page.sentMessages.length >= 2, 6000);
        assert(calls.join(',') === 'list_projects', `Control: expected exactly one execution, got ${calls.join(',')}`);
        assert(page.sentMessages.length === 2, `Control: expected one auto-returned result, got ${page.sentMessages.length}`);
        const reply = page.sentMessages[1];
        assert(
          (reply.match(/<function_result\b/g) || []).length === 1,
          `Control: reply must contain exactly one tool result: ${reply}`,
        );
        assert(reply.includes('call_id="71"') && reply.includes('GATE_WAKE_MARK'), `Control: reply must carry this result: ${reply}`);
      } else {
        // Auto-execute (500ms) + coalesced submit (1000ms) + settle (800ms) must all have elapsed.
        await sleep(2800);
        assert(calls.length === 0, `Auto Execute off must prevent any tool execution, got ${calls.length}`);
        assert(
          page.sentMessages.length === 1,
          `Auto Execute off must not send a result message, got ${page.sentMessages.length}`,
        );
        assert(!page.sentMessages[0].includes('<function_result'), 'Only the original prompt may be sent');
        assert((page.ta.value || '') === '', `No result draft may be left in the composer, got: ${page.ta.value}`);
        assert(chipCount() === 0, `No result chip may be queued, got ${chipCount()}`);
      }
    };

    await runCase(true);
    await runCase(false);
  });

  // Test 12: same reply, different call_ids — each executes once, one combined result message
  await runTest('Deferred AI Studio cards with two call_ids each execute once and auto-return one combined result', async () => {
    timeOffset = 0;
    const page = await mountLateTurnPage('/prompts/late-two-calls');
    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string) => {
        calls.push(name);
        return name === 'list_projects' ? 'PAIR_A' : 'PAIR_B';
      },
    };

    submitPrompt(page, 'Run two tools');
    const userTurn = page.appendUserTurn('pair-user', '');
    const { block: modelBlock } = page.appendModelTurn('pair-model', '');
    const pre = document.createElement('pre');
    pre.textContent = [
      '{"type":"function_call_start","name":"list_projects","call_id":21}',
      '{"type":"parameter","key":"filter","value":"a"}',
      '{"type":"function_call_end","call_id":21}',
      '{"type":"function_call_start","name":"work_on_project","call_id":22}',
      '{"type":"parameter","key":"project","value":"b"}',
      '{"type":"function_call_end","call_id":22}',
    ].join('\n');
    modelBlock.replaceWith(pre);
    assert(getAistudioProvenance(pre) === null, 'Both cards start unbound');
    assert(renderFunctionCall(pre, { current: false }), 'Both cards should render');

    userTurn.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = 'Run two tools';

    await waitFor(() => page.sentMessages.length >= 2 && calls.length >= 2, 7000);
    assert(calls.length === 2, `Each call_id must execute once: ${calls.join(',')}`);
    assert(new Set(calls).size === 2, `Two distinct calls expected: ${calls.join(',')}`);
    assert(page.sentMessages.length === 2, `Expected one combined result message, got ${page.sentMessages.length}`);
    const reply = page.sentMessages[1];
    const tags = [...reply.matchAll(/<function_result call_id="(\d+)">/g)].map(m => m[1]);
    assert(tags.length === 2 && tags.includes('21') && tags.includes('22'), `Reply must carry both results once: ${reply}`);
    assert(reply.includes('PAIR_A') && reply.includes('PAIR_B'), `Reply must carry both outputs: ${reply}`);

    checkForUnprocessedFunctionCalls();
    renderFunctionCall(pre, { current: false });
    await sleep(1000);
    assert(calls.length === 2, `No duplicate execution after rescan: ${calls.join(',')}`);
    assert(page.sentMessages.length === 2, 'No duplicate send after rescan');
  });

  // Test 13: user manually runs while the deferred card is waiting — automatic path must not run again
  await runTest('Manual Run during a deferred AI Studio card suppresses the automatic re-run', async () => {
    timeOffset = 0;
    const page = await mountLateTurnPage('/prompts/late-manual');
    let calls = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        calls++;
        return 'MANUAL_MARK';
      },
    };

    submitPrompt(page, 'Manual race');
    const userTurn = page.appendUserTurn('manual-user', '');
    const { block: modelBlock } = page.appendModelTurn('manual-model', '');
    const pre = buildCallPre('list_projects', 31, ['{"type":"parameter","key":"query","value":"manual"}']);
    modelBlock.replaceWith(pre);
    assert(renderFunctionCall(pre, { current: false }), 'Card should render');
    const runButton = pre.parentElement?.querySelector<HTMLButtonElement>('.execute-button');
    assert(!!runButton, 'Run button must exist while the card waits');

    // Bind the turn (the automatic recheck is triggered by this change) and immediately run manually.
    userTurn.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = 'Manual race';
    const manualRun = (runButton as any).onclick();
    await manualRun;

    await waitFor(() => page.sentMessages.length >= 2, 5000);
    await sleep(1200);
    assert(calls === 1, `Manual + automatic paths must execute once, got ${calls}`);
    assert(page.sentMessages.length === 2, `Expected exactly one result message, got ${page.sentMessages.length}`);
    assert((page.sentMessages[1].match(/<function_result\b/g) || []).length === 1, 'Exactly one tool result in the reply');
  });

  await runTest('A manual Run before user text arrives survives card remount and leaves its sibling eligible', async () => {
    timeOffset = 0;
    const page = await mountLateTurnPage('/prompts/late-manual-remount');
    const calls: string[] = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (_name: string, args: { query: string }) => {
        calls.push(args.query);
        return args.query;
      },
    };
    submitPrompt(page, 'Manual before binding');
    const user = page.appendUserTurn('late-manual-user', '');
    const { block } = page.appendModelTurn('late-manual-model', '');
    const manual = buildCallPre('list_projects', 31, ['{"type":"parameter","key":"query","value":"MANUAL_ONLY"}']);
    block.replaceWith(manual);
    assert(renderFunctionCall(manual, { current: false }), 'Manual card should render');
    const card = manual.parentElement!.querySelector<HTMLElement>('.function-block')!;
    assert(!getAistudioProvenance(card), 'User text must still be missing at manual Run');
    await (card.querySelector('.execute-button') as any).onclick();
    assert(calls.join(',') === 'MANUAL_ONLY', 'Manual Run should execute immediately');

    const remount = document.createElement('pre');
    remount.textContent = manual.textContent;
    const sibling = buildCallPre('list_projects', 32, ['{"type":"parameter","key":"query","value":"AUTO_SIBLING"}']);
    card.remove();
    manual.replaceWith(remount, sibling);
    renderFunctionCall(remount, { current: false });
    renderFunctionCall(sibling, { current: false });
    user.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = 'Manual before binding';
    await waitFor(() => page.sentMessages.length >= 2, 6000);
    await sleep(800);
    assert(calls.join(',') === 'MANUAL_ONLY,AUTO_SIBLING', `Expected each tool once, got ${calls.join(',')}`);
    assert(page.sentMessages.length === 2, 'Expected just the prompt and the authorized sibling result');
    const reply = page.sentMessages[1];
    assert(reply.includes('AUTO_SIBLING') && !reply.includes('MANUAL_ONLY'), 'Only the verified sibling result may auto-send');
  });

  // Test 14: never adopt history, a later turn, or a card from another conversation
  await runTest('Deferred adoption fails closed for history, later turns and other conversations', async () => {
    // 14a. Historical replay while auto-execute/insert/submit are on
    {
      timeOffset = 0;
      window.__setMockPath('/prompts/late-history');
      const page = mountAistudioDom();
      setupStoresAndAdapter();
      let calls = 0;
      (window as any).mcpClient = { isReady: () => true, callTool: async () => { calls++; return 'HISTORY'; } };
      page.appendUserTurn('hist-user', 'old prompt');
      const { block: histModel } = page.appendModelTurn('hist-model', '');
      const histPre = buildCallPre('list_projects', 41, ['{"type":"parameter","key":"query","value":"old"}']);
      histModel.replaceWith(histPre);
      initializeAistudioTurnGate();
      await automationService.initialize();
      assert(renderFunctionCall(histPre, { current: false }), 'Historical card should render');
      checkForUnprocessedFunctionCalls();
      await sleep(1200);
      assert(calls === 0, `Historical card must not auto-execute, got ${calls}`);
      assert(page.sentMessages.length === 0, 'Historical card must not send');
    }

    // 14b. A later turn's card must not be adopted by the current submission
    {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      const page = await mountLateTurnPage('/prompts/late-next-turn');
      let calls = 0;
      (window as any).mcpClient = { isReady: () => true, callTool: async () => { calls++; return 'CURRENT'; } };

      submitPrompt(page, 'Current turn');
      page.appendUserTurn('current-user', 'Current turn');
      const { block: firstModel } = page.appendModelTurn('current-model', '');
      const firstPre = buildCallPre('list_projects', 51, ['{"type":"parameter","key":"query","value":"current"}']);
      firstModel.replaceWith(firstPre);
      assert(renderFunctionCall(firstPre, { current: false }), 'Current card renders');
      await waitFor(() => calls === 1 && page.sentMessages.length >= 2, 6000);
      assert(calls === 1, `Current turn executes once, got ${calls}`);

      page.appendUserTurn('later-user', 'Something else entirely');
      const { block: laterModel } = page.appendModelTurn('later-model', '');
      const laterPre = buildCallPre('work_on_project', 52, ['{"type":"parameter","key":"project","value":"later"}']);
      laterModel.replaceWith(laterPre);
      assert(renderFunctionCall(laterPre, { current: false }), 'Later card renders');
      checkForUnprocessedFunctionCalls();
      await sleep(1200);
      assert(calls === 1, `Later turn card must not auto-execute, got ${calls}`);
      assert(page.sentMessages.length === 2, `Later turn card must not send, got ${page.sentMessages.length}`);
    }

    // 14c. Navigating away while a card is pending cancels it even if its text arrives afterwards
    {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      const page = await mountLateTurnPage('/prompts/late-nav-a');
      let calls = 0;
      (window as any).mcpClient = { isReady: () => true, callTool: async () => { calls++; return 'NAV'; } };

      submitPrompt(page, 'Pending then leave');
      const userTurn = page.appendUserTurn('nav-user', '');
      const { block: modelBlock } = page.appendModelTurn('nav-model', '');
      const pre = buildCallPre('list_projects', 61, ['{"type":"parameter","key":"query","value":"nav"}']);
      modelBlock.replaceWith(pre);
      assert(renderFunctionCall(pre, { current: false }), 'Pending card renders');

      window.__setMockPath('/prompts/late-nav-b');
      window.dispatchEvent(new Event('popstate'));
      await sleep(100);
      userTurn.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = 'Pending then leave';
      checkForUnprocessedFunctionCalls();
      await sleep(1200);
      assert(calls === 0, `Card must not be adopted after navigation, got ${calls}`);
      assert(page.sentMessages.length === 1, `Only the original prompt may be sent, got ${page.sentMessages.length}`);
    }

    // 14d. Same profile with revision bump before deferred adoption must fail closed
    {
      inputChips.teardown();
      automationService.cleanup();
      __resetAistudioTurnGateForTests();
      timeOffset = 0;
      try {
        const page = await mountLateTurnPage('/prompts/late-revision-bump');
        useConnectionStore.setState(state => ({
          ...state,
          status: 'connected',
          activeProfileId: 'prof-same',
          activeRevision: 1,
        }));
        let calls = 0;
        (window as any).mcpClient = { isReady: () => true, callTool: async () => { calls++; return 'REV_BUMP'; } };

        submitPrompt(page, 'Pending then revision bump');
        const userTurn = page.appendUserTurn('rev-user', '');
        const { block: modelBlock } = page.appendModelTurn('rev-model', '');
        const pre = buildCallPre('list_projects', 62, ['{"type":"parameter","key":"query","value":"rev"}']);
        modelBlock.replaceWith(pre);
        assert(renderFunctionCall(pre, { current: false }), '14d pending card renders');
        assert(isAistudioTurnDeferred(pre) === true, '14d card must be deferred before userTurn text arrives');

        useConnectionStore.setState(state => ({
          ...state,
          status: 'connected',
          activeProfileId: 'prof-same',
          activeRevision: 2,
        }));
        userTurn.querySelector<HTMLElement>('ms-text-chunk div')!.textContent = 'Pending then revision bump';
        checkForUnprocessedFunctionCalls();
        await sleep(1200);
        assert(calls === 0, `14d card must not execute after same-profile revision bump, got ${calls}`);
        assert(page.sentMessages.length === 1, `14d only the original prompt may be sent, got ${page.sentMessages.length}`);
      } finally {
        useConnectionStore.setState(state => ({
          ...state,
          activeProfileId: null,
          activeRevision: null,
        }));
      }
    }
  });


  // Plan B Section 2.2.1a: Positive unknown-tool 0 RPC, multi-card batch = 1 round, 2-round cap, both Tool result render orders, valid tool reset
  await runTest('Plan B: unknown tool 0 RPC, multi-card 1-round batch, 2-round cap, both render orders, valid tool recovery', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/plan-b-pos');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
    useToolStore.setState(state => ({
      ...state,
      availableTools: [
        { name: 'webcodex.list_projects', description: 'List projects', schema: '{}' },
        { name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' },
        { name: 'webcodex.disabled_secret', description: 'Disabled tool', schema: '{}' },
      ],
      enabledTools: new Set(['webcodex.list_projects', 'webcodex.run_shell']),
      catalogListVerified: true,
      enablementLoadedOk: true,
      isRefreshingCatalog: false,
      isLoadingEnablement: false,
    }));
    initializeAistudioTurnGate();
    await automationService.initialize();

    const origSend = (contextBridge as any).sendMessage.bind(contextBridge);
    let rpcCalls = 0;
    (contextBridge as any).sendMessage = async (_target: string, type: string, payload?: any) => {
      if (type === 'mcp:call-tool') {
        rpcCalls++;
        return { result: `REAL_OK:${payload?.toolName ?? payload?.name}` };
      }
      return {};
    };
    const { mcpClient } = await import('@src/core/mcp-client');
    (mcpClient as any).isInitialized = true;
    (window as any).mcpClient = mcpClient;
    try {
      // Round 1: two unknown cards in one model reply -> 0 RPC, merged into 1 auto-return (counts as 1 round)
      submitPrompt(page, 'Plan B positive start');
      page.appendUserTurn('pb-u1', 'Plan B positive start');
      const { block: m1 } = page.appendModelTurn('pb-m1', '');
      const pre1 = document.createElement('pre');
      pre1.textContent = [
        JSON.stringify({ type: 'function_call_start', name: 'google:search', call_id: 101 }),
        JSON.stringify({ type: 'parameter', key: 'query', value: 'x' }),
        JSON.stringify({ type: 'function_call_end', call_id: 101 }),
        JSON.stringify({ type: 'function_call_start', name: 'webcodex.fake_edit', call_id: 102 }),
        JSON.stringify({ type: 'function_call_end', call_id: 102 }),
      ].join('\n');
      m1.replaceWith(pre1);
      assert(renderFunctionCall(pre1, { current: false }), 'Round 1 unknown cards must render');
      await waitFor(() => page.sentMessages.length >= 2, 6000);
      assert(rpcCalls === 0, `Round 1 unknown batch must make 0 RPCs, got ${rpcCalls}`);
      assert(page.sentMessages[1].includes('google:search'), 'Round 1 reply must mention google:search');
      assert(page.sentMessages[1].includes('webcodex.fake_edit'), 'Round 1 reply must mention webcodex.fake_edit');
      assert(!page.sentMessages[1].includes('webcodex.disabled_secret'), 'Round 1 reply must not leak disabled tool');

      // Render Tool result bubble BEFORE next turn check (order 1)
      const u2 = page.appendUserTurn('pb-u2', page.sentMessages[1]);
      renderFunctionResult(u2.querySelector<HTMLElement>('ms-text-chunk')!, { current: false });

      // Round 2: another unknown card -> 0 RPC, 1 auto-return
      const { block: m2 } = page.appendModelTurn('pb-m2', '');
      const pre2 = buildCallPre('webcodex.second_fake', 103, []);
      m2.replaceWith(pre2);
      assert(renderFunctionCall(pre2, { current: false }), 'Round 2 unknown card must render');
      await waitFor(() => page.sentMessages.length >= 3, 6000);
      assert(rpcCalls === 0, `Round 2 unknown must make 0 RPCs, got ${rpcCalls}`);

      // Round 3: budget exhausted -> stops at Run, 0 RPC, 0 auto-return
      page.appendUserTurn('pb-u3', page.sentMessages[2]);
      const { block: m3 } = page.appendModelTurn('pb-m3', '');
      const pre3 = buildCallPre('webcodex.third_fake', 104, []);
      m3.replaceWith(pre3);
      assert(renderFunctionCall(pre3, { current: false }), 'Round 3 unknown card must render');
      await sleep(1200);
      assert(rpcCalls === 0, `Round 3 stopped card must make 0 RPCs, got ${rpcCalls}`);
      assert(page.sentMessages.length === 3, `Round 3 must stop at Run, got ${page.sentMessages.length} sends`);

      // Subsequent valid tool executes via real RPC and auto-returns, resetting the 2-round unknown budget
      const { block: m4 } = page.appendModelTurn('pb-m4', '');
      const pre4 = buildCallPre('webcodex.list_projects', 105, []);
      m4.replaceWith(pre4);
      assert(renderFunctionCall(pre4, { current: false }), 'Valid tool card must render');
      await waitFor(() => page.sentMessages.length >= 4, 6000);
      assert(rpcCalls === 1, `Valid tool must make 1 RPC, got ${rpcCalls}`);
      assert(page.sentMessages[3].includes('REAL_OK:webcodex.list_projects'), 'Valid tool output must auto-return');

      // Order 2: render next model turn & run turn check BEFORE folding u4 into Tool result card,
      // and verify the valid tool success truly reset the 2-round unknown budget (0 extra RPCs).
      const u4 = page.appendUserTurn('pb-u4', page.sentMessages[3]);
      const { block: m5 } = page.appendModelTurn('pb-m5', '');
      const pre5 = buildCallPre('webcodex.after_valid_reset', 106, []);
      m5.replaceWith(pre5);
      assert(renderFunctionCall(pre5, { current: false }), 'Post-reset unknown card must render');
      renderFunctionResult(u4.querySelector<HTMLElement>('ms-text-chunk')!, { current: false });
      await waitFor(() => page.sentMessages.length >= 5, 6000);
      assert(rpcCalls === 1, `Post-reset unknown tool must make 0 extra RPCs, got ${rpcCalls}`);
      assert(page.sentMessages[4].includes('webcodex.after_valid_reset'), 'Post-reset unknown tool must auto-return after valid-tool budget reset');
    } finally {
      (contextBridge as any).sendMessage = origSend;
    }
  });

  // Plan B Section 2.2.1b: Reset on new user prompt without valid tool, SPA isolation, and catalog change mid-flight
  await runTest('Plan B: new user prompt resets budget without valid tool, SPA isolates, catalog change spares valid call and cancels queued unknown', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/plan-b-reset');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
    useToolStore.setState(state => ({
      ...state,
      availableTools: [{ name: 'webcodex.list_projects', description: 'List', schema: '{}' }],
      enabledTools: new Set(['webcodex.list_projects']),
      catalogListVerified: true,
      enablementLoadedOk: true,
      isRefreshingCatalog: false,
      isLoadingEnablement: false,
    }));
    initializeAistudioTurnGate();
    await automationService.initialize();

    const origSend = (contextBridge as any).sendMessage.bind(contextBridge);
    let rpcCalls = 0;
    let resolveSlowValid: ((v: any) => void) | null = null;
    (contextBridge as any).sendMessage = (_target: string, type: string) => {
      if (type === 'mcp:call-tool') {
        rpcCalls++;
        return new Promise(resolve => {
          resolveSlowValid = resolve;
        });
      }
      return Promise.resolve({});
    };
    const { mcpClient } = await import('@src/core/mcp-client');
    (mcpClient as any).isInitialized = true;
    (window as any).mcpClient = mcpClient;
    try {
      submitPrompt(page, 'Task A');
      page.appendUserTurn('pbr-u1', 'Task A');
      const { block: m1 } = page.appendModelTurn('pbr-m1', '');
      const pre1 = buildCallPre('webcodex.bad_1', 201, []);
      m1.replaceWith(pre1);
      renderFunctionCall(pre1, { current: false });
      await waitFor(() => page.sentMessages.length >= 2, 6000);

      page.appendUserTurn('pbr-u2', page.sentMessages[1]);
      const { block: m2 } = page.appendModelTurn('pbr-m2', '');
      const pre2 = buildCallPre('webcodex.bad_2', 202, []);
      m2.replaceWith(pre2);
      renderFunctionCall(pre2, { current: false });
      await waitFor(() => page.sentMessages.length >= 3, 6000);

      // New user prompt resets budget without running any valid tool
      submitPrompt(page, 'Task B fresh');
      page.appendUserTurn('pbr-u3', 'Task B fresh');
      const { block: m3 } = page.appendModelTurn('pbr-m3', '');
      const pre3 = buildCallPre('webcodex.bad_3', 203, []);
      m3.replaceWith(pre3);
      renderFunctionCall(pre3, { current: false });
      await waitFor(() => page.sentMessages.length >= 5, 6000);
      assert(rpcCalls === 0, `Unknown calls before valid tool must make 0 RPCs, got ${rpcCalls}`);

      // Mid-flight valid tool survives catalog change while queued unknown card cancels cleanly without stuck Running
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoExecuteDelay: 1 } }));
      page.appendUserTurn('pbr-u4', page.sentMessages[4]);
      const { block: m4 } = page.appendModelTurn('pbr-m4', '');
      const preValid = buildCallPre('webcodex.list_projects', 204, []);
      const preQueuedUnknown = buildCallPre('webcodex.queued_unknown', 205, []);
      m4.replaceWith(preValid, preQueuedUnknown);
      renderFunctionCall(preValid, { current: false });
      renderFunctionCall(preQueuedUnknown, { current: false });
      await waitFor(() => rpcCalls === 1, 5000);
      // Change catalog while valid tool is in flight and unknown card is queued behind it
      useToolStore.getState().setAvailableTools([
        { name: 'webcodex.list_projects', description: 'List', schema: '{}' },
        { name: 'webcodex.run_shell', description: 'Run', schema: '{}' },
      ], { verified: true });
      resolveSlowValid!({ result: 'VALID_SURVIVED' });
      await waitFor(() => page.sentMessages.length >= 6, 6000);
      await sleep(800);
      assert(page.sentMessages[5].includes('VALID_SURVIVED'), 'In-flight valid tool must still deliver after catalog change');
      assert(!page.sentMessages[5].includes('webcodex.queued_unknown'), 'Queued unknown card must cancel on catalog change');
      const queuedCard = Array.from(document.querySelectorAll('.function-block')).find(el =>
        el.textContent?.includes('webcodex.queued_unknown'),
      );
      assert(Boolean(queuedCard), 'Cancelled unknown card must remain in DOM');
      assert(!queuedCard!.classList.contains('exec-running'), 'Cancelled unknown card must not remain stuck in exec-running');

      // SPA navigation to a different chat isolates the unknown-tool budget cleanly
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoExecuteDelay: 0 } }));
      window.__setMockPath('/prompts/plan-b-other-spa');
      window.dispatchEvent(new Event('popstate'));
      await sleep(80);
      submitPrompt(page, 'Task C in new SPA chat');
      page.appendUserTurn('pbr-u5', 'Task C in new SPA chat');
      const { block: m5 } = page.appendModelTurn('pbr-m5', '');
      const preSpa = buildCallPre('webcodex.spa_isolated_unknown', 206, []);
      m5.replaceWith(preSpa);
      assert(renderFunctionCall(preSpa, { current: false }), 'SPA-isolated unknown card must render');
      await waitFor(() => page.sentMessages.length >= 8, 6000);
      assert(rpcCalls === 1, `SPA-isolated unknown tool must make 0 extra RPCs, got ${rpcCalls}`);
      assert(page.sentMessages[7].includes('webcodex.spa_isolated_unknown'), 'SPA-isolated chat must have independent recovery budget');
    } finally {
      (contextBridge as any).sendMessage = origSend;
    }
  });

  // Plan B Section 2.2.1c: Negatives (disabled / browser_* / Disable All) + synthetic vs trusted manual Run + semi-auto + historical
  await runTest('Plan B: negatives blocked, trusted manual Run returns once without resetting budget, semi-auto works, historical blocked', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/plan-b-neg');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
    useToolStore.setState(state => ({
      ...state,
      availableTools: [
        { name: 'webcodex.list_projects', description: 'List', schema: '{}' },
        { name: 'webcodex.disabled_tool', description: 'Disabled', schema: '{}' },
        { name: 'browser_click', description: 'Browser', schema: '{}' },
      ],
      enabledTools: new Set(['webcodex.list_projects']),
      catalogListVerified: true,
      enablementLoadedOk: true,
      isRefreshingCatalog: false,
      isLoadingEnablement: false,
    }));
    initializeAistudioTurnGate();
    await automationService.initialize();

    const origSend = (contextBridge as any).sendMessage.bind(contextBridge);
    let rpcCalls = 0;
    (contextBridge as any).sendMessage = async (_target: string, type: string) => {
      if (type === 'mcp:call-tool') rpcCalls++;
      return {};
    };
    const { mcpClient } = await import('@src/core/mcp-client');
    (mcpClient as any).isInitialized = true;
    (window as any).mcpClient = mcpClient;
    try {
      // Historical unknown card before any submission
      page.appendUserTurn('pbn-hist-u', 'old');
      const { block: mh } = page.appendModelTurn('pbn-hist-m', '');
      const preHist = buildCallPre('webcodex.hist_unknown', 300, []);
      mh.replaceWith(preHist);
      renderFunctionCall(preHist, { current: false });
      const histBtn = preHist.parentElement!.querySelector<HTMLButtonElement>('.execute-button')!;
      histBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await sleep(800);
      assert(page.sentMessages.length === 0, 'Historical unknown card manual Run must not auto-return');

      // Disabled real tool & browser_* must not auto-execute or auto-return
      submitPrompt(page, 'Negatives check');
      page.appendUserTurn('pbn-u1', 'Negatives check');
      const { block: m1 } = page.appendModelTurn('pbn-m1', '');
      const preDis = buildCallPre('webcodex.disabled_tool', 301, []);
      const preBr = buildCallPre('browser_click', 302, []);
      m1.replaceWith(preDis, preBr);
      renderFunctionCall(preDis, { current: false });
      renderFunctionCall(preBr, { current: false });
      await sleep(1000);
      assert(rpcCalls === 0 && page.sentMessages.length === 1, 'Disabled tool and browser_* must not auto-execute');

      // Exhaust 2 rounds, then Round 3 synthetic .click() -> 0 return, trusted manual click -> 1 return & no budget reset
      const { block: m2 } = page.appendModelTurn('pbn-m2', '');
      const p1 = buildCallPre('webcodex.u_1', 303, []);
      m2.replaceWith(p1);
      renderFunctionCall(p1, { current: false });
      await waitFor(() => page.sentMessages.length >= 2, 6000);

      page.appendUserTurn('pbn-u2', page.sentMessages[1]);
      const { block: m3 } = page.appendModelTurn('pbn-m3', '');
      const p2 = buildCallPre('webcodex.u_2', 304, []);
      m3.replaceWith(p2);
      renderFunctionCall(p2, { current: false });
      await waitFor(() => page.sentMessages.length >= 3, 6000);

      page.appendUserTurn('pbn-u3', page.sentMessages[2]);
      const { block: m4 } = page.appendModelTurn('pbn-m4', '');
      const p3 = buildCallPre('webcodex.u_3', 305, []);
      m4.replaceWith(p3);
      renderFunctionCall(p3, { current: false });
      await sleep(900);
      assert(page.sentMessages.length === 3, 'Round 3 must stop at Run');
      const btn3 = p3.parentElement!.querySelector<HTMLButtonElement>('.execute-button')!;
      btn3.click(); // synthetic click must be blocked
      await sleep(800);
      assert(rpcCalls === 0 && page.sentMessages.length === 3, 'Round 3 synthetic .click() must produce 0 RPC and 0 auto-return');

      // Trusted manual click -> 0 RPC, 1 auto-return, does NOT reset 2-round budget
      btn3.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await waitFor(() => page.sentMessages.length >= 4, 6000);
      assert(rpcCalls === 0, 'Round 3 trusted manual click must make 0 RPCs');
      assert(page.sentMessages[3].includes('webcodex.u_3'), 'Round 3 trusted manual click must return local error');

      // Round 4 must STILL stop at Run because manual Run does not reset budget
      page.appendUserTurn('pbn-u4', page.sentMessages[3]);
      const { block: m5 } = page.appendModelTurn('pbn-m5', '');
      const p4 = buildCallPre('webcodex.u_4', 306, []);
      m5.replaceWith(p4);
      renderFunctionCall(p4, { current: false });
      await sleep(900);
      assert(page.sentMessages.length === 4, 'Round 4 must still stop at Run after manual Run');

      // Semi-auto mode (autoExecute=false, autoInsert=true, autoSubmit=true): trusted manual click returns once
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoExecute: false, autoInsert: true, autoSubmit: true } }));
      submitPrompt(page, 'Semi-auto task');
      page.appendUserTurn('pbn-u-semi', 'Semi-auto task');
      const { block: mSemi } = page.appendModelTurn('pbn-m-semi', '');
      const pSemi = buildCallPre('webcodex.u_semi', 308, []);
      mSemi.replaceWith(pSemi);
      renderFunctionCall(pSemi, { current: false });
      await sleep(700);
      assert(page.sentMessages.length === 5, 'Semi-auto unknown card must not auto-execute when autoExecute=false');
      const btnSemi = pSemi.parentElement!.querySelector<HTMLButtonElement>('.execute-button')!;
      btnSemi.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      await waitFor(() => page.sentMessages.length >= 6, 6000);
      assert(rpcCalls === 0, 'Semi-auto trusted manual click must make 0 RPCs');
      assert(page.sentMessages.length >= 6 && page.sentMessages[5].includes('webcodex.u_semi'), 'Semi-auto trusted manual click must auto-return');

      // Disable All blocks unknown recovery
      useToolStore.setState(state => ({ ...state, enabledTools: new Set() }));
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoExecute: true } }));
      submitPrompt(page, 'Disable all task');
      page.appendUserTurn('pbn-u5', 'Disable all task');
      const { block: m6 } = page.appendModelTurn('pbn-m6', '');
      const p5 = buildCallPre('webcodex.u_5', 307, []);
      m6.replaceWith(p5);
      renderFunctionCall(p5, { current: false });
      await sleep(900);
      assert(rpcCalls === 0 && page.sentMessages.length === 7, 'Disable All must block unknown auto-recovery');
    } finally {
      (contextBridge as any).sendMessage = origSend;
    }
  });

  // Issue #16: AI Studio Playground multi-line array (trailing comma) + multi-line function_call_start + function_call negative
  await runTest('Issue #16: AI Studio Playground parses multi-line function_call_start & trailing-comma array items, and rejects function_call drift', async () => {
    timeOffset = 0;
    window.__setMockPath('/prompts/issue16-playground');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
    useToolStore.setState(state => ({
      ...state,
      availableTools: [
        { name: 'webcodex.read_files', description: 'Read files', schema: '{}' },
      ],
      enabledTools: new Set(['webcodex.read_files']),
      catalogListVerified: true,
      enablementLoadedOk: true,
      isRefreshingCatalog: false,
      isLoadingEnablement: false,
    }));
    initializeAistudioTurnGate();
    await automationService.initialize();

    const calls: Array<{ name: string; args: any }> = [];
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async (name: string, args: any) => {
        calls.push({ name, args });
        return `AISTUDIO_ITEMS:${Array.isArray(args?.items) ? args.items.length : 'NOT_ARRAY'}`;
      },
    };

    submitPrompt(page, 'Read two files');
    page.appendUserTurn('i16-u1', 'Read two files');
    const { block: m1 } = page.appendModelTurn('i16-m1', '');
    const pre = document.createElement('pre');
    pre.setAttribute('data-block-id', 'i16-multiline-call');
    pre.textContent = [
      '{',
      '  "type": "function_call_start",',
      '  "name": "webcodex.read_files",',
      '  "call_id": 77,',
      '}',
      '{"type": "parameter", "key": "project", "value": "~p8"}',
      '{"type": "parameter", "key": "items", "value": [',
      '  {"path": "src/one.ts", "start_line": 1, "limit": 100},',
      '  {"path": "src/two.ts", "start_line": 1, "limit": 200},',
      ']}',
      '{"type": "function_call_end", "call_id": 77}',
    ].join('\n');
    m1.replaceWith(pre);

    assert(renderFunctionCall(pre, { current: false }) === true, 'AI Studio multi-line card must render');
    await waitFor(() => page.sentMessages.length >= 2, 7000, 'AI Studio multi-line tool result must submit');
    await sleep(300);
    assert(calls.length === 1, `expected 1 tool call, got ${calls.length}`);
    assert(calls[0].name === 'webcodex.read_files', `expected webcodex.read_files, got ${calls[0].name}`);
    assert(Array.isArray(calls[0].args?.items) && calls[0].args.items.length === 2, 'items must be native Array(2)');
    assert(page.sentMessages.length === 2, `expected 2 total messages (prompt + 1 result), got ${page.sentMessages.length}`);
    assert(page.sentMessages[1].includes('call_id="77"') && page.sentMessages[1].includes('AISTUDIO_ITEMS:2'), 'submitted result must preserve call_id 77 and array count');

    // Negative: type="function_call" malformed drift on AI Studio -> 0 cards, 0 calls, 0 Gemini recovery hints
    const { block: m2 } = page.appendModelTurn('i16-m2', '');
    const badPre = document.createElement('pre');
    badPre.textContent = [
      '{"type": "function_call", "call_id": "1", "name": "read_files"}',
      '{"type": "parameter", "key": "project", "value": "~p8"}',
    ].join('\n');
    m2.replaceWith(badPre);
    assert(renderFunctionCall(badPre, { current: false }) === false, 'function_call drift must not render as a card on AI Studio');
    await sleep(500);
    assert(calls.length === 1, 'function_call drift must make 0 tool calls on AI Studio');
    assert(document.querySelector('[data-mcp-shorthand-hint]') === null, 'AI Studio must never show Gemini shorthand recovery hint');
  });

  // Issue #19 Test 1: Cold-start hidden third-party panel must not be selected; real AI Studio composer gets MCP button
  await runTest('Issue #19: Cold-start hidden third-party panel is ignored and real AI Studio composer receives MCP button', async () => {
    window.__setMockPath('/prompts/new_chat');
    document.body.innerHTML = '';

    const gvPanel = document.createElement('div');
    gvPanel.id = 'gv-pm-panel';
    gvPanel.className = 'gv-hidden';
    gvPanel.style.display = 'none';
    const gvForm = document.createElement('form');
    gvForm.className = 'gv-pm-add-form gv-hidden';
    const gvTa = document.createElement('textarea');
    gvTa.className = 'gv-pm-input-text';
    gvForm.appendChild(gvTa);
    gvPanel.appendChild(gvForm);
    document.body.appendChild(gvPanel);

    const adapter = setupStoresAndAdapter();
    try {
      assert((adapter as any).findButtonInsertionPoint() === null, 'Hidden third-party panel must yield null insertion point');
      await adapter.activate();
      await sleep(160);
      assert(document.querySelectorAll('#mcp-button-wrapper').length === 0, 'Must not inject into hidden third-party panel');

      // Mount real AI Studio composer
      const boxContainer = document.createElement('div');
      boxContainer.className = 'prompt-box-container';
      const buttonsRow = document.createElement('div');
      buttonsRow.className = 'buttons-row';
      const buttonWrapper = document.createElement('div');
      buttonWrapper.className = 'button-wrapper';
      const msRun = document.createElement('ms-run-button');
      const runBtn = document.createElement('button');
      runBtn.type = 'submit';
      runBtn.textContent = 'Run';
      msRun.appendChild(runBtn);
      buttonWrapper.appendChild(msRun);
      buttonsRow.appendChild(buttonWrapper);
      boxContainer.appendChild(buttonsRow);
      document.body.appendChild(boxContainer);

      await waitFor(() => document.querySelectorAll('#mcp-button-wrapper').length === 1, 2000, 'MCP button should be injected after composer mounts');
      const wrappers = document.querySelectorAll<HTMLElement>('#mcp-button-wrapper');
      assert(wrappers.length === 1, `Expected exactly 1 wrapper, got ${wrappers.length}`);
      assert(wrappers[0].parentElement === buttonWrapper, 'Wrapper must be injected into AI Studio .button-wrapper');
      assert(isElementVisible(wrappers[0]), 'Injected wrapper must be visible');
      assert(wrappers[0].dataset.mcpInsertionTier === 'primary', `Expected primary tier, got ${wrappers[0].dataset.mcpInsertionTier}`);
    } finally {
      await adapter.cleanup();
    }
  });

  // Issue #19 Test 2: Visible third-party modal earlier in DOM must not hijack insertion point or findChatInputElement
  await runTest('Issue #19: Visible third-party modal earlier in DOM cannot hijack button insertion or chat input', async () => {
    window.__setMockPath('/prompts/new_chat');
    document.body.innerHTML = '';

    const extModal = document.createElement('div');
    extModal.className = 'ext-modal';
    const extForm = document.createElement('form');
    const extTa = document.createElement('textarea');
    extTa.className = 'textarea';
    extTa.setAttribute('placeholder', 'Ask third-party extension');
    extForm.appendChild(extTa);
    extModal.appendChild(extForm);
    document.body.appendChild(extModal);

    const hiddenExtModal = document.createElement('div');
    hiddenExtModal.className = 'ext-modal-hidden';
    hiddenExtModal.style.display = 'none';
    const hiddenExtTa = document.createElement('textarea');
    hiddenExtTa.className = 'textarea';
    hiddenExtTa.setAttribute('aria-label', 'Enter a prompt');
    hiddenExtModal.appendChild(hiddenExtTa);
    document.body.appendChild(hiddenExtModal);

    const adapter = setupStoresAndAdapter();
    try {
      assert(isElementVisible(extTa, { requireLayoutBox: true }), 'Third-party modal textarea should be visible in test setup');
      assert((adapter as any).findButtonInsertionPoint() === null, 'Visible third-party modal must not be selected as insertion point');
      assert(findChatInputElement() === null, 'findChatInputElement must not pick visible or hidden third-party textarea');

      await adapter.activate();
      await sleep(160);
      assert(document.querySelectorAll('#mcp-button-wrapper').length === 0, 'No wrapper should be injected into third-party modal');

      // Mount real AI Studio composer after the third-party modal
      const promptBox = document.createElement('ms-prompt-box');
      const boxContainer = document.createElement('div');
      boxContainer.className = 'prompt-box-container';
      const realTa = document.createElement('textarea');
      realTa.className = 'textarea';
      realTa.setAttribute('aria-label', 'Enter a prompt');
      const buttonsRow = document.createElement('div');
      buttonsRow.className = 'buttons-row';
      const buttonWrapper = document.createElement('div');
      buttonWrapper.className = 'button-wrapper';
      buttonsRow.appendChild(buttonWrapper);
      boxContainer.append(realTa, buttonsRow);
      promptBox.appendChild(boxContainer);
      document.body.appendChild(promptBox);

      await waitFor(() => document.querySelectorAll('#mcp-button-wrapper').length === 1, 2000, 'Wrapper should inject into AI Studio .button-wrapper');
      const wrapper = document.getElementById('mcp-button-wrapper')!;
      assert(wrapper.parentElement === buttonWrapper, 'Wrapper must be inside AI Studio .button-wrapper');
      assert(findChatInputElement() === realTa, 'findChatInputElement must return AI Studio textarea');
    } finally {
      await adapter.cleanup();
    }
  });

  // Issue #19 regression: a third-party textarea may reuse an AI Studio label, but must not win
  // before the actual composer is mounted.
  await runTest('Issue #19: Exact AI Studio textarea labels remain scoped to the composer', async () => {
    window.__setMockPath('/prompts/new_chat');
    document.body.innerHTML = '';

    const extensionModal = document.createElement('div');
    const extensionTextarea = document.createElement('textarea');
    extensionTextarea.className = 'textarea';
    extensionTextarea.setAttribute('aria-label', 'Enter a prompt');
    extensionModal.appendChild(extensionTextarea);
    document.body.appendChild(extensionModal);

    assert(findChatInputElement() === null, 'A matching third-party textarea must not be selected');

    const promptBox = document.createElement('ms-prompt-box');
    const boxContainer = document.createElement('div');
    boxContainer.className = 'prompt-box-container';
    const realTextarea = document.createElement('textarea');
    realTextarea.className = 'textarea';
    realTextarea.setAttribute('aria-label', 'Enter a prompt');
    boxContainer.appendChild(realTextarea);
    promptBox.appendChild(boxContainer);
    document.body.appendChild(promptBox);

    assert(findChatInputElement() === realTextarea, 'The matching textarea inside AI Studio composer must be selected');
  });

  // Issue #19 Test 3: Hidden decoy .buttons-row elements (display:none, visibility:hidden, opacity:0, aria-hidden) are skipped
  await runTest('Issue #19: Hidden decoy .buttons-row containers are skipped in favor of visible AI Studio .buttons-row', async () => {
    window.__setMockPath('/prompts/new_chat');
    document.body.innerHTML = '';

    const promptBox = document.createElement('ms-prompt-box');
    const boxContainer = document.createElement('div');
    boxContainer.className = 'prompt-box-container';

    const makeDecoyRow = (hideFn: (el: HTMLElement) => void) => {
      const row = document.createElement('div');
      row.className = 'buttons-row decoy-row';
      const bw = document.createElement('div');
      bw.className = 'button-wrapper';
      row.appendChild(bw);
      hideFn(row);
      return row;
    };

    boxContainer.appendChild(makeDecoyRow(el => { el.style.display = 'none'; }));
    boxContainer.appendChild(makeDecoyRow(el => { el.style.visibility = 'hidden'; }));
    boxContainer.appendChild(makeDecoyRow(el => { el.style.opacity = '0'; }));
    boxContainer.appendChild(makeDecoyRow(el => { el.setAttribute('aria-hidden', 'true'); }));

    const visibleRow = document.createElement('div');
    visibleRow.className = 'buttons-row real-visible-row';
    const visibleWrapper = document.createElement('div');
    visibleWrapper.className = 'button-wrapper';
    visibleRow.appendChild(visibleWrapper);
    boxContainer.appendChild(visibleRow);
    promptBox.appendChild(boxContainer);
    document.body.appendChild(promptBox);

    const adapter = setupStoresAndAdapter();
    try {
      const pt = (adapter as any).findButtonInsertionPoint();
      assert(pt !== null, 'Should find visible .buttons-row');
      assert(pt.container === visibleWrapper, 'Should hit visible AI Studio .button-wrapper, skipping all 4 hidden decoys');
      assert(pt.tier === 'primary', `Expected primary tier, got ${pt.tier}`);
    } finally {
      await adapter.cleanup();
    }
  });

  // Issue #19 Test 4: Fallback -> Primary automatic migration preserving the same DOM node
  await runTest('Issue #19: Fallback to primary automatic migration moves existing wrapper without duplication', async () => {
    window.__setMockPath('/prompts/new_chat');
    document.body.innerHTML = '';

    const boxContainer = document.createElement('div');
    boxContainer.className = 'prompt-box-container';
    const ta = document.createElement('textarea');
    ta.className = 'textarea';
    ta.setAttribute('aria-label', 'Enter a prompt');
    boxContainer.appendChild(ta);
    document.body.appendChild(boxContainer);

    const adapter = setupStoresAndAdapter();
    try {
      await adapter.activate();
      await waitFor(() => document.querySelectorAll('#mcp-button-wrapper').length === 1, 1500, 'Fallback wrapper should be injected');
      const initialWrapper = document.getElementById('mcp-button-wrapper') as HTMLElement;
      assert(initialWrapper.parentElement === boxContainer, 'Initial fallback wrapper should live in .prompt-box-container');
      assert(initialWrapper.dataset.mcpInsertionTier === 'fallback', `Expected fallback tier, got ${initialWrapper.dataset.mcpInsertionTier}`);

      // Now mount primary .buttons-row > .button-wrapper
      const buttonsRow = document.createElement('div');
      buttonsRow.className = 'buttons-row';
      const buttonWrapper = document.createElement('div');
      buttonWrapper.className = 'button-wrapper';
      buttonsRow.appendChild(buttonWrapper);
      boxContainer.appendChild(buttonsRow);

      await waitFor(() => {
        const w = document.getElementById('mcp-button-wrapper') as HTMLElement | null;
        return Boolean(w && w.parentElement === buttonWrapper && w.dataset.mcpInsertionTier === 'primary');
      }, 2000, 'Wrapper should migrate from fallback to primary .button-wrapper');

      const wrappers = document.querySelectorAll<HTMLElement>('#mcp-button-wrapper');
      assert(wrappers.length === 1, `Expected exactly 1 wrapper after migration, got ${wrappers.length}`);
      assert(wrappers[0] === initialWrapper, 'Migrated wrapper should reuse the exact same DOM node');
      assert(wrappers[0].dataset.mcpInsertionTier === 'primary', 'Tier should update to primary');
    } finally {
      await adapter.cleanup();
    }
  });

  // Issue #19 Test 5: Parent hidden self-healing (Scenario A: transient hide/restore; Scenario B: migrate to new visible container)
  await runTest('Issue #19: Parent hidden self-healing handles transient hide recovery and migration to new visible container', async () => {
    window.__setMockPath('/prompts/new_chat');
    document.body.innerHTML = '';

    const oldBox = document.createElement('div');
    oldBox.className = 'prompt-box-container old-box';
    const oldRow = document.createElement('div');
    oldRow.className = 'buttons-row';
    const oldBtnWrapper = document.createElement('div');
    oldBtnWrapper.className = 'button-wrapper';
    oldRow.appendChild(oldBtnWrapper);
    oldBox.appendChild(oldRow);
    document.body.appendChild(oldBox);

    const adapter = setupStoresAndAdapter();
    try {
      await adapter.activate();
      await waitFor(() => document.querySelectorAll('#mcp-button-wrapper').length === 1, 1500, 'Initial wrapper should inject');
      const initialWrapper = document.getElementById('mcp-button-wrapper') as HTMLElement;
      assert(initialWrapper.parentElement === oldBtnWrapper, 'Initial wrapper in oldBtnWrapper');

      // Scenario A: transiently hide parent with no other visible container -> preserve wrapper, recover when unhidden
      oldBox.style.display = 'none';
      await sleep(220);
      assert(document.querySelectorAll('#mcp-button-wrapper').length === 1, 'Wrapper must be preserved during transient hide');
      assert(document.getElementById('mcp-button-wrapper') === initialWrapper, 'Same wrapper node preserved');
      assert(!isElementVisible(initialWrapper), 'Wrapper should currently be hidden');

      oldBox.style.removeProperty('display');
      await sleep(220);
      assert(isElementVisible(initialWrapper), 'Wrapper must immediately become visible again when parent restores');
      assert(document.querySelectorAll('#mcp-button-wrapper').length === 1, 'No duplicate wrappers after restore');

      // Scenario B: mount new visible composer first, let childList settle, then hide old parent via pure attribute change
      const newBox = document.createElement('div');
      newBox.className = 'prompt-box-container new-box';
      const newRow = document.createElement('div');
      newRow.className = 'buttons-row';
      const newBtnWrapper = document.createElement('div');
      newBtnWrapper.className = 'button-wrapper';
      newRow.appendChild(newBtnWrapper);
      newBox.appendChild(newRow);
      document.body.appendChild(newBox);

      await sleep(220);
      assert(document.getElementById('mcp-button-wrapper') === initialWrapper, 'Wrapper stays intact after mounting newBox');
      assert(initialWrapper.parentElement === oldBtnWrapper, 'Wrapper should remain in oldBtnWrapper while oldBox is still visible');

      // Pure style attribute mutation (zero childList mutations) must trigger ancestorObserver and migrate wrapper
      oldBox.style.display = 'none';

      await waitFor(() => {
        const w = document.getElementById('mcp-button-wrapper');
        return Boolean(w && w.parentElement === newBtnWrapper && isElementVisible(w));
      }, 2000, 'Wrapper should auto-migrate to new visible .button-wrapper');

      const wrappers = document.querySelectorAll<HTMLElement>('#mcp-button-wrapper');
      assert(wrappers.length === 1, `Expected 1 wrapper after migration, got ${wrappers.length}`);
      assert(wrappers[0] === initialWrapper, 'Migrated wrapper should be the same DOM node');
    } finally {
      await adapter.cleanup();
    }
  });

  // Issue #19 Test 6: /apps/<id> workspace end-to-end insertion path with hidden + visible third-party textareas earlier in DOM
  await runTest('Issue #19: /apps/<id> workspace inserts MCP button into ms-code-assistant-chat .buttons-row despite third-party textareas', async () => {
    window.__setMockPath('/apps/test-workspace-id');
    document.body.innerHTML = '';

    // Hidden third-party textarea
    const hiddenPanel = document.createElement('div');
    hiddenPanel.style.display = 'none';
    const hiddenForm = document.createElement('form');
    const hiddenTa = document.createElement('textarea');
    hiddenForm.appendChild(hiddenTa);
    hiddenPanel.appendChild(hiddenForm);
    document.body.appendChild(hiddenPanel);

    // Visible third-party modal textarea
    const visibleModal = document.createElement('div');
    visibleModal.className = 'ext-modal';
    const modalForm = document.createElement('form');
    const modalTa = document.createElement('textarea');
    modalForm.appendChild(modalTa);
    visibleModal.appendChild(modalForm);
    document.body.appendChild(visibleModal);

    // Real /apps/<id> workspace composer
    const chatHost = document.createElement('ms-code-assistant-chat');
    const inputContainer = document.createElement('div');
    inputContainer.className = 'input-container';
    const appTa = document.createElement('textarea');
    appTa.setAttribute('placeholder', 'Make changes, add new features, ask for anything');
    inputContainer.appendChild(appTa);
    const buttonsRow = document.createElement('div');
    buttonsRow.className = 'buttons-row';
    const sendBtn = document.createElement('button');
    sendBtn.className = 'send-button';
    sendBtn.textContent = 'Send';
    buttonsRow.appendChild(sendBtn);
    chatHost.append(inputContainer, buttonsRow);
    document.body.appendChild(chatHost);

    const adapter = setupStoresAndAdapter();
    try {
      const pt = (adapter as any).findButtonInsertionPoint();
      assert(pt !== null, 'findButtonInsertionPoint must succeed on /apps/<id>');
      assert(pt.container === buttonsRow, 'Insertion container must be ms-code-assistant-chat .buttons-row');
      assert(pt.tier === 'primary', `Expected primary tier, got ${pt.tier}`);

      await adapter.activate();
      await waitFor(() => document.querySelectorAll('#mcp-button-wrapper').length === 1, 1500, 'MCP button should be injected on /apps/<id>');
      const wrappers = document.querySelectorAll<HTMLElement>('#mcp-button-wrapper');
      assert(wrappers.length === 1, `Expected 1 wrapper, got ${wrappers.length}`);
      assert(wrappers[0].parentElement === buttonsRow, 'Wrapper must be inside ms-code-assistant-chat .buttons-row');
      assert(isElementVisible(wrappers[0]), 'Wrapper must be visible on /apps/<id>');
    } finally {
      await adapter.cleanup();
    }
  });

  // Issue #19 Test 7: Multi-account /u/<n> path matching in isSupported()
  await runTest('Issue #19: Multi-account isSupported() supports /u/<n> prefixes and rejects /u/<n>/apikey', async () => {
    const adapter = setupStoresAndAdapter();
    const supportedPaths = [
      '/prompts/new_chat',
      '/u/1/prompts/new_chat',
      '/u/1/app/prompts/new_chat',
      '/u/1/',
      '/u/1',
      '/u/1/apps?foo=1',
    ];
    for (const p of supportedPaths) {
      window.__setMockPath(p);
      assert(adapter.isSupported() === true, `Expected isSupported() === true for ${p}`);
    }

    const unsupportedPaths = ['/u/1/apikey', '/apikey', '/u/1/settings'];
    for (const p of unsupportedPaths) {
      window.__setMockPath(p);
      assert(adapter.isSupported() === false, `Expected isSupported() === false for ${p}`);
    }
  });

  // Issue #19 Test 8: display:contents Angular custom elements & immediate cleanup after activate/onPageChanged leaves no residue
  await runTest('Issue #19: display:contents custom elements stay visible for insertion and immediate cleanup leaves no residue', async () => {
    window.__setMockPath('/apps/display-contents-ws');
    document.body.innerHTML = '';

    const chatHost = document.createElement('ms-code-assistant-chat');
    chatHost.style.display = 'contents';
    const buttonsRow = document.createElement('div');
    buttonsRow.className = 'buttons-row';
    const msRun = document.createElement('ms-run-button');
    msRun.style.display = 'contents';
    const runBtn = document.createElement('button');
    runBtn.type = 'submit';
    runBtn.setAttribute('aria-label', 'Run');
    runBtn.textContent = 'Run';
    msRun.appendChild(runBtn);
    buttonsRow.appendChild(msRun);
    chatHost.appendChild(buttonsRow);
    document.body.appendChild(chatHost);

    const adapter = setupStoresAndAdapter();
    try {
      assert(isElementVisible(chatHost), 'display:contents ms-code-assistant-chat must be considered visible');
      assert(isElementVisible(msRun), 'display:contents ms-run-button must be considered visible');

      const pt = (adapter as any).findButtonInsertionPoint();
      assert(pt !== null, 'findButtonInsertionPoint must succeed when composer root has display:contents');
      assert(pt.container === buttonsRow, 'Insertion point should target .buttons-row inside display:contents root');
      assert(pt.tier === 'primary', `Expected primary tier, got ${pt.tier}`);

      // Hidden ancestor of display:contents element must still report invisible
      const hiddenWrap = document.createElement('div');
      hiddenWrap.style.display = 'none';
      const hiddenContents = document.createElement('ms-prompt-box');
      hiddenContents.style.display = 'contents';
      hiddenWrap.appendChild(hiddenContents);
      document.body.appendChild(hiddenWrap);
      assert(!isElementVisible(hiddenContents), 'display:contents inside display:none ancestor must be invisible');

      // Activate, schedule onPageChanged timers, and immediately cleanup -> must leave zero nodes and never resurrect
      await adapter.activate();
      adapter.onPageChanged?.('https://aistudio.google.com/apps/display-contents-ws', 'https://aistudio.google.com/prompts/new_chat');
      await adapter.cleanup();
      assert(document.querySelectorAll('#mcp-button-wrapper, #mcp-popover-container').length === 0, 'Immediate cleanup must remove all MCP nodes');

      await sleep(220);
      assert(document.querySelectorAll('#mcp-button-wrapper, #mcp-popover-container').length === 0, 'Cleaned-up adapter must not resurrect MCP nodes');
    } finally {
      await adapter.cleanup();
    }
  });

  // Query-string first-turn migration & chip reconciliation tests
  await runTest('First-send URL migration from /app/prompts/new_chat?model=... keeps tool-result chip past watchdog and submits once', async () => {
    timeOffset = 0;
    window.__setMockPath('/app/prompts/new_chat?model=gemini-4-hydrogen');
    assert(location.pathname === '/app/prompts/new_chat', `Expected pathname without query, got ${location.pathname}`);
    assert(location.search === '?model=gemini-4-hydrogen', `Expected query in location.search, got ${location.search}`);

    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    await adapter.insertText(sampleInstructions, { source: 'instructions' });
    page.ta.value = '请用 webcodex 列出项目';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    await sleep(450);
    assert(page.sentMessages.length === 1, 'Prompt sent on query-bearing new_chat');

    page.appendUserTurn('turn-U-QMIG', page.sentMessages[0]);
    await sleep(20);
    const { block } = page.appendModelTurn('turn-M-QMIG', 'list_projects');
    const prov = getAistudioProvenance(block);
    assert(prov !== null, 'Model turn admitted on query-bearing new_chat');
    const inv = claimAistudioAutomaticInvocation(prov, '1');
    assert(!!inv && registerAistudioInvocation(prov, '1', inv), 'Invocation registered');

    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: '<function_result call_id="1">\n{"projects":["p1"]}\n</function_result>',
        callId: '1',
        functionName: 'list_projects',
        skipAutoInsertCheck: false,
        provenance: prov,
        invocationId: inv,
      },
    }));

    // Wait for tool-result chip to mount while URL is still /app/prompts/new_chat?model=gemini-4-hydrogen
    await waitFor(() => inputChips.hasPendingChips(), 800, 'Tool-result chip should mount before migration');
    const fromHref = location.href;
    assert(fromHref.includes('?model=gemini-4-hydrogen'), `Expected query in captured href, got ${fromHref}`);

    // Simulate AI Studio Drive auto-save rewriting URL via history.replaceState
    history.replaceState(null, '', '/app/prompts/1zKG03seQRDFXYyQc2j6SWCMGs0bO2FXM');
    const toHref = location.href;
    assert(
      isFirstTurnIdMigration(fromHref, toHref),
      `Expected isFirstTurnIdMigration=true for ${fromHref} -> ${toHref}`,
    );
    assert(
      isSameAistudioConversation(fromHref, prov, inv),
      'isSameAistudioConversation must accept full query-bearing href after migration',
    );

    // Wait past the 800ms inputChips watchdog and coalesced submit settle window
    await sleep(900);
    assert(
      inputChips.hasPendingChips() || page.sentMessages.length === 2,
      'Tool-result chip must survive the 800ms watchdog after query-bearing first-turn migration',
    );

    await waitFor(() => page.sentMessages.length === 2, 2500, 'Expected auto-submit after query-bearing first-turn migration');
    assert(page.sentMessages[1].includes('"projects":["p1"]'), 'Submitted message must contain tool result');
    assert(!inputChips.hasPendingChips(), 'Chips should be cleared after successful submit');
  });

  await runTest('Same-pathname query/hash change is same conversation (not migration) and preserves sequential tool-result chips', async () => {
    timeOffset = 0;
    window.__setMockPath('/app/prompts/new_chat?model=gemini-4-hydrogen');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    // First complete a legitimate first-turn migration so cycle.firstSendMigrated === true
    page.ta.value = 'First turn prompt for query-change check';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    page.appendUserTurn('turn-U-QONLY', 'First turn prompt for query-change check');
    await sleep(20);
    const { block } = page.appendModelTurn('turn-M-QONLY', 'list_projects');
    const prov = getAistudioProvenance(block)!;
    assert(prov !== null, 'Model turn admitted');

    history.replaceState(null, '', '/app/prompts/named-query-1?model=a');
    assert(
      isFirstTurnIdMigration(
        'https://aistudio.google.com/app/prompts/new_chat?model=gemini-4-hydrogen',
        'https://aistudio.google.com/app/prompts/named-query-1?model=a',
      ),
      'Legitimate first-turn migration to query-bearing named chat should be allowed',
    );

    // Now test same-pathname query/hash change on the ALREADY-MIGRATED named chat
    const hrefA = 'https://aistudio.google.com/app/prompts/named-query-1?model=a';
    const hrefB = 'https://aistudio.google.com/app/prompts/named-query-1?model=b#top';
    assert(isSameConversationHref(hrefA, hrefB), 'Same pathname with different query/hash must be same conversation');
    assert(!isFirstTurnIdMigration(hrefA, hrefB), 'Same pathname with different query/hash must NOT be treated as first-turn migration');

    // Sequential tool results arriving across a query-only change must BOTH be preserved & submitted once
    const inv1 = claimAistudioAutomaticInvocation(prov, '1')!;
    const inv2 = claimAistudioAutomaticInvocation(prov, '2')!;
    assert(registerAistudioInvocation(prov, '1', inv1), 'inv1 registered');
    assert(registerAistudioInvocation(prov, '2', inv2), 'inv2 registered');

    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: '<function_result call_id="1">\nfirst-result\n</function_result>',
        callId: '1',
        functionName: 'list_projects',
        skipAutoInsertCheck: false,
        provenance: prov,
        invocationId: inv1,
      },
    }));
    await waitFor(() => inputChips.hasPendingChips(), 600, 'First chip should be captured');

    // Query/hash mutates on the same pathname BEFORE second tool result arrives
    history.replaceState(null, '', '/app/prompts/named-query-1?model=b#top');
    await sleep(150);

    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: '<function_result call_id="2">\nsecond-result\n</function_result>',
        callId: '2',
        functionName: 'list_projects',
        skipAutoInsertCheck: false,
        provenance: prov,
        invocationId: inv2,
      },
    }));

    await waitFor(() => page.sentMessages.length === 2, 3000, 'Both sequential results should coalesce and submit once');
    assert(page.sentMessages[1].includes('first-result'), 'First result must NOT be pruned across query-only URL change');
    assert(page.sentMessages[1].includes('second-result'), 'Second result must be included in coalesced submit');
  });

  await runTest('User clicking history link from query-bearing new_chat invalidates cycle and prunes stale chip even while old DOM stays attached', async () => {
    timeOffset = 0;
    window.__setMockPath('/app/prompts/new_chat?model=gemini-4-hydrogen');
    const page = mountAistudioDom();
    setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    page.ta.value = 'Run tool then click history link';
    page.ta.dispatchEvent(new Event('input', { bubbles: true }));
    page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
    page.appendUserTurn('turn-U-QNAV', 'Run tool then click history link');
    await sleep(20);
    const { block } = page.appendModelTurn('turn-M-QNAV', 'list_projects');
    const prov = getAistudioProvenance(block)!;
    const inv = claimAistudioAutomaticInvocation(prov, '1')!;
    registerAistudioInvocation(prov, '1', inv);

    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: '<function_result call_id="1">\nleaked-if-not-pruned\n</function_result>',
        callId: '1',
        functionName: 'list_projects',
        skipAutoInsertCheck: false,
        provenance: prov,
        invocationId: inv,
      },
    }));
    await waitFor(() => inputChips.hasPendingChips(), 600, 'Chip captured before user clicks history link');

    const fromHref = location.href;
    // User clicks a history conversation link while old user turn DOM is still mounted
    const histLink = document.createElement('a');
    histLink.href = '/app/prompts/hist-clicked-999';
    histLink.textContent = 'Old Conversation';
    histLink.addEventListener('click', e => {
      e.preventDefault();
      history.pushState(null, '', '/app/prompts/hist-clicked-999');
    });
    document.body.appendChild(histLink);
    histLink.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));

    await sleep(100);
    assert(
      !isFirstTurnIdMigration(fromHref, location.href),
      'User-initiated click from query-bearing new_chat must NOT be allowed as first-turn migration',
    );
    assert(
      !isAistudioDeliveryAuthorized(prov, inv, '1'),
      'Delivery authority must be invalidated after user clicks history link',
    );

    // Watchdog / submit check must prune the stale chip and never submit into the clicked conversation
    await sleep(2200);
    assert(!inputChips.hasPendingChips(), 'Stale tool-result chip must be pruned after navigating to history chat');
    assert(page.sentMessages.length === 1, `Must not auto-submit into clicked history chat, got ${page.sentMessages.length} sends`);
  });

  await runTest('Stale tool-result chip from prior new_chat session is not laundered by a newer session migration', async () => {
    timeOffset = 0;
    window.__setMockPath('/app/prompts/new_chat?model=gemini-4-hydrogen');
    const page = mountAistudioDom();
    const adapter = setupStoresAndAdapter();
    initializeAistudioTurnGate();
    await automationService.initialize();

    const session1 = getAistudioPlaygroundTurnSessionId();
    // Capture a tool-result chip in session 1 on /app/prompts/new_chat?model=gemini-4-hydrogen
    await adapter.insertText('<function_result call_id="old">\nstale-session-1-payload\n</function_result>', {
      source: 'tool-result',
    });
    assert(inputChips.hasPendingChips(), 'Session 1 chip captured');

    // User navigates away to another chat and back to /app/prompts/new_chat?model=gemini-4-hydrogen (new sessionGeneration)
    history.pushState(null, '', '/app/prompts/other-chat-123');
    await sleep(50);
    history.pushState(null, '', '/app/prompts/new_chat?model=gemini-4-hydrogen');
    await sleep(50);
    const session2 = getAistudioPlaygroundTurnSessionId();
    assert(session2 > session1, `Expected sessionGeneration to advance (${session1} -> ${session2})`);

    // Start a real submission cycle in session 2 without triggering inputChips.onClick early,
    // so the stale session 1 chip actually reaches post-migration reconciliation.
    beginUserSubmission('Fresh session 2 prompt');
    page.appendUserTurn('turn-U-S2', 'Fresh session 2 prompt');
    await sleep(20);
    const { block } = page.appendModelTurn('turn-M-S2', 'list_projects');
    assert(getAistudioProvenance(block) !== null, 'Session 2 model turn admitted');

    history.replaceState(null, '', '/app/prompts/fresh-session-2-id');
    assert(
      isFirstTurnIdMigration(
        'https://aistudio.google.com/app/prompts/new_chat?model=gemini-4-hydrogen',
        'https://aistudio.google.com/app/prompts/fresh-session-2-id',
      ),
      'Session 2 migration is valid',
    );
    assert(
      inputChips.hasPendingChips(),
      'Precondition: stale session 1 chip must still be present right before migration reconcile',
    );

    // Reconciling must drop the session 1 chip instead of laundering its sessionId into session 2
    inputChips.reconcileToolResultChips(location.href);
    assert(!inputChips.hasPendingChips(), 'Stale session 1 chip must NOT be laundered into session 2');
  });

  await runTest('Multi-account /u/<n>/ prefix allows same-account first-turn migration and blocks cross-account migration', async () => {
    // Subcase A: /u/0/ new_chat?model=... -> /u/0/ named chat succeeds
    {
      timeOffset = 0;
      window.__setMockPath('/u/0/app/prompts/new_chat?model=gemini-4-hydrogen');
      const page = mountAistudioDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();

      page.ta.value = 'Account 0 first prompt';
      page.ta.dispatchEvent(new Event('input', { bubbles: true }));
      page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      page.appendUserTurn('turn-U-ACCT0', 'Account 0 first prompt');
      await sleep(20);
      const { block } = page.appendModelTurn('turn-M-ACCT0', 'list_projects');
      assert(getAistudioProvenance(block) !== null, 'Model turn admitted on /u/0/ new_chat');

      const fromHref = location.href;
      history.replaceState(null, '', '/u/0/app/prompts/same-acct-chat-1');
      assert(
        isFirstTurnIdMigration(fromHref, location.href),
        'Same-account /u/0/ first-turn migration with query must be allowed',
      );
      __resetAistudioTurnGateForTests();
    }

    // Subcase B: /u/0/ new_chat?model=... -> /u/1/ named chat MUST fail closed
    {
      timeOffset = 0;
      window.__setMockPath('/u/0/app/prompts/new_chat?model=gemini-4-hydrogen');
      const page = mountAistudioDom();
      setupStoresAndAdapter();
      initializeAistudioTurnGate();

      page.ta.value = 'Account 0 prompt before account switch';
      page.ta.dispatchEvent(new Event('input', { bubbles: true }));
      page.runBtn.dispatchEvent(makeTrustedEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
      page.appendUserTurn('turn-U-ACCT-X', 'Account 0 prompt before account switch');
      await sleep(20);
      const { block } = page.appendModelTurn('turn-M-ACCT-X', 'list_projects');
      assert(getAistudioProvenance(block) !== null, 'Model turn admitted on /u/0/');

      const fromHref = location.href;
      history.replaceState(null, '', '/u/1/app/prompts/other-acct-chat-2');
      assert(
        !isFirstTurnIdMigration(fromHref, location.href),
        'Cross-account /u/0/ -> /u/1/ transition must NEVER be treated as first-turn migration',
      );
    }
  });

  Date.now = realDateNow;
  window.__testResults = results;
  window.__testsDone = true;
}

void main();
