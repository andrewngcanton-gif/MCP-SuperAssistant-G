// Regression tests for tool execution lifecycle, cancellation, timeout, and retry races

import { renderFunctionCall, renderedFunctionBlocks } from '@src/render_prescript/src/renderer/functionBlock';
import { bindCardExecutionLifecycle } from '@src/render_prescript/src/renderer/executionLifecycle';
import { createHistoryPanel, updateHistoryPanel } from '@src/render_prescript/src/renderer/functionHistory';
import { useToolStore } from '@src/stores/tool.store';
import { useUIStore } from '@src/stores/ui.store';
import { eventBus } from '@src/events';
import { isCancelledToolError, isTimeoutToolError } from '@src/types/stores';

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

function mountCard(toolName: string, callId: string): HTMLElement {
  document.body.innerHTML = '';
  const pre = document.createElement('pre');
  pre.textContent = [
    JSON.stringify({ type: 'function_call_start', name: toolName, call_id: callId }),
    JSON.stringify({ type: 'parameter', key: 'x', value: 1 }),
    JSON.stringify({ type: 'function_call_end', call_id: callId }),
  ].join('\n');
  document.body.appendChild(pre);
  const ok = renderFunctionCall(pre, { current: false });
  assert(ok, 'renderFunctionCall should render card');
  const block = document.querySelector<HTMLElement>('.function-block');
  assert(block, 'Rendered .function-block should exist');
  return block!;
}

async function runTest(name: string, fn: () => Promise<void>) {
  try {
    useToolStore.setState({ toolExecutions: {}, isExecuting: false, lastExecutionId: null });
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoExecute: false, autoDiscovery: false },
    }));
    localStorage.clear();
    renderedFunctionBlocks.clear();
    delete (window as any).mcpClient;
    await fn();
    results.push({ name, pass: true });
  } catch (err: any) {
    results.push({ name, pass: false, error: err?.stack || String(err) });
  } finally {
    useToolStore.setState({ toolExecutions: {}, isExecuting: false, lastExecutionId: null });
    localStorage.clear();
    renderedFunctionBlocks.clear();
    delete (window as any).mcpClient;
  }
}

async function main() {
  window.__setMockHost('chatgpt.com');
  window.__setMockPath('/c/test-lifecycle');

  // Test 1: Store terminal lock, deduped start event, and error classification helpers
  await runTest('ToolStore terminal lock, no duplicate start event, and error classifiers', async () => {
    let startEvents = 0;
    const unsub = eventBus.on('tool:execution-started', () => {
      startEvents++;
    });
    try {
      const id = useToolStore.getState().enqueueToolExecution('demo_tool', { a: 1 }, { callId: '1' });
      assert(useToolStore.getState().isExecuting === true, 'Queued execution should set isExecuting=true');
      assert(useToolStore.getState().getToolExecution(id)?.status === 'queued', 'Initial status should be queued');

      useToolStore.getState().startToolExecution('demo_tool', { a: 1 }, { id, callId: '1' });
      useToolStore.getState().startToolExecution('demo_tool', { a: 1 }, { id, callId: '1' });
      assert(startEvents === 1, `Expected 1 tool:execution-started event, got ${startEvents}`);

      useToolStore.getState().cancelToolExecution(id, 'Cancelled by user');
      assert(useToolStore.getState().getToolExecution(id)?.status === 'cancelled', 'Status should be cancelled');
      assert(useToolStore.getState().isExecuting === false, 'isExecuting should become false after terminal status');

      // One-way terminal lock: late progress/completion cannot overwrite cancelled
      useToolStore.getState().updateToolExecutionProgress(id, { progress: 50, total: 100 });
      useToolStore.getState().completeToolExecution(id, { ok: true }, 'succeeded');
      assert(useToolStore.getState().getToolExecution(id)?.status === 'cancelled', 'Terminal status must remain locked');

      assert(isCancelledToolError('Cancelled by user'), 'Cancelled by user should classify as cancelled');
      assert(isCancelledToolError('AbortError: The operation was aborted'), 'AbortError should classify as cancelled');
      assert(isCancelledToolError('Request canceled'), 'Request canceled should classify as cancelled');
      assert(!isCancelledToolError('git rebase aborted'), 'Business error "git rebase aborted" must NOT classify as cancelled');
      assert(!isCancelledToolError('order already cancelled'), 'Business error "order already cancelled" must NOT classify as cancelled');
      assert(isTimeoutToolError('MCP error -32001: Request timed out'), 'MCP -32001 should classify as timeout');
      assert(!isTimeoutToolError('Invalid argument: timeout must be > 0'), 'Validation error mentioning timeout must NOT classify as timeout');
    } finally {
      unsub();
    }
  });

  // Test 2: Cancelling a queued card clears mcpExecutionId so FIRST Retry click succeeds
  await runTest('Cancelling a queued card allows first Retry click to execute cleanly', async () => {
    const block = mountCard('demo_tool', '10');
    const executeButton = block.querySelector<HTMLButtonElement>('.execute-button')!;
    const buttonText = executeButton.querySelector<HTMLElement>('span')!;

    let calls = 0;
    (window as any).mcpClient = {
      isReady: () => true,
      cancelToolExecution: async (execId: string) => {
        useToolStore.getState().cancelToolExecution(execId, 'Cancelled by user');
        return true;
      },
      callTool: async (_name: string, _args: any, opts?: { executionId?: string }) => {
        const pre = opts?.executionId ? useToolStore.getState().getToolExecution(opts.executionId) : undefined;
        if (pre?.status === 'cancelled') throw new Error('Cancelled by user');
        calls++;
        return { ok: true };
      },
    };

    const queuedId = useToolStore.getState().enqueueToolExecution('demo_tool', { x: 1 }, { callId: '10' });
    block.dataset.mcpExecutionId = queuedId;
    bindCardExecutionLifecycle(block, queuedId, { executeButton, buttonText });

    assert(block.classList.contains('exec-queued'), 'Card should display exec-queued');
    const cancelBtn = block.querySelector<HTMLButtonElement>('.cancel-exec-button');
    assert(cancelBtn, 'Cancel button should be present while queued');
    cancelBtn!.click();

    assert(block.classList.contains('exec-cancelled'), 'Card should transition to exec-cancelled');
    assert(!block.dataset.mcpExecutionId, 'Stale queued mcpExecutionId should be cleared on cancel');
    assert(!executeButton.disabled, 'Execute/Retry button should be re-enabled after cancel');

    executeButton.click();
    await sleep(60);
    assert(calls === 1, `First Retry click should invoke callTool once, got ${calls}`);
    assert(block.classList.contains('exec-success'), 'Card should transition to exec-success on first Retry');
  });

  // Test 3: Cancel-vs-resolve race must not render success or auto-deliver cancelled result
  await runTest('Cancel-vs-resolve race keeps card cancelled and blocks auto-delivery', async () => {
    const block = mountCard('browser_read_tab', '11');
    const executeButton = block.querySelector<HTMLButtonElement>('.execute-button')!;

    let resolvePending!: (val: any) => void;
    let autoCompleteEvents = 0;
    const onComplete = () => {
      autoCompleteEvents++;
    };
    document.addEventListener('mcp:tool-execution-complete', onComplete);

    (window as any).mcpClient = {
      isReady: () => true,
      cancelToolExecution: async (execId: string) => {
        useToolStore.getState().cancelToolExecution(execId, 'Cancelled by user');
        return true;
      },
      callTool: () => new Promise(resolve => { resolvePending = resolve; }),
    };

    try {
      executeButton.click();
      await sleep(20);
      assert(block.classList.contains('exec-running'), 'Card should be running');
      const cancelBtn = block.querySelector<HTMLButtonElement>('.cancel-exec-button')!;
      cancelBtn.click();

      assert(block.classList.contains('exec-cancelled'), 'Card should immediately show exec-cancelled');
      assert(!executeButton.querySelector('.execute-spinner'), 'Spinner should be removed immediately on cancel');

      // Now simulate late resolution from a non-abortable tool (e.g. browser_* race)
      resolvePending({ content: [{ type: 'text', text: 'stale late output' }] });
      await sleep(60);

      assert(block.classList.contains('exec-cancelled'), 'Late resolve must NOT flip cancelled card to exec-success');
      assert(autoCompleteEvents === 0, `Cancelled call must NOT dispatch mcp:tool-execution-complete, got ${autoCompleteEvents}`);
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
    }
  });

  // Test 4: Cancel followed by immediate Retry must not be stomped when the first call rejects later
  await runTest('Immediate Retry after Cancel is not stomped by late rejection of first call', async () => {
    const block = mountCard('slow_tool', '12');
    const executeButton = block.querySelector<HTMLButtonElement>('.execute-button')!;

    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (val: any) => void;
    let callCount = 0;

    (window as any).mcpClient = {
      isReady: () => true,
      cancelToolExecution: async (execId: string) => {
        useToolStore.getState().cancelToolExecution(execId, 'Cancelled by user');
        return true;
      },
      callTool: () => {
        callCount++;
        if (callCount === 1) return new Promise((_, reject) => { rejectFirst = reject; });
        return new Promise(resolve => { resolveSecond = resolve; });
      },
    };

    executeButton.click();
    await sleep(20);
    block.querySelector<HTMLButtonElement>('.cancel-exec-button')!.click();
    assert(!executeButton.disabled, 'Retry should be enabled right after cancel');

    // Immediately click Retry before first call rejects
    executeButton.click();
    await sleep(20);
    assert(callCount === 2, 'Second call should have started');
    assert(block.classList.contains('exec-running'), 'Card should be running second attempt');
    assert(executeButton.disabled, 'Execute button should be disabled during second attempt');

    // Late rejection from first call arrives
    rejectFirst(new Error('Cancelled by user'));
    await sleep(40);
    assert(block.classList.contains('exec-running'), 'First call rejection must NOT overwrite second attempt status');
    assert(executeButton.disabled, 'First call rejection must NOT re-enable button during second attempt');

    // Second call finishes
    resolveSecond({ ok: 'second' });
    await sleep(40);
    assert(block.classList.contains('exec-success'), 'Second attempt should complete as exec-success');
    assert(!executeButton.disabled, 'Button should re-enable after second attempt finishes');
  });

  // Test 5: Business errors mentioning "aborted"/"cancelled" must stay failed and still report ERROR to the model
  await runTest('Business errors containing aborted/cancelled are reported to model and not swallowed', async () => {
    const block = mountCard('run_shell', '13');
    const executeButton = block.querySelector<HTMLButtonElement>('.execute-button')!;

    const reported: string[] = [];
    const onComplete = (e: Event) => {
      reported.push((e as CustomEvent).detail?.result || '');
    };
    document.addEventListener('mcp:tool-execution-complete', onComplete);

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('git rebase aborted: conflict in README.md');
      },
    };

    try {
      executeButton.click();
      await sleep(80);
      assert(block.classList.contains('exec-error'), 'Business error must show exec-error, not exec-cancelled');
      assert(reported.length === 1, `Expected ERROR to be dispatched once to model, got ${reported.length}`);
      assert(reported[0].includes('git rebase aborted'), 'Reported error should preserve original message');
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
    }
  });

  // Test 6: Negative MCP JSON-RPC error codes preserved verbatim; timed_out & progress badge formatting work
  await runTest('Negative JSON-RPC errors stay verbatim, and timed_out / progress badges render accurately', async () => {
    const block1 = mountCard('db_query', '14');
    const btn1 = block1.querySelector<HTMLButtonElement>('.execute-button')!;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: async () => {
        throw new Error('MCP error -32602: connection_id is required');
      },
    };
    btn1.click();
    await sleep(60);
    assert(block1.classList.contains('exec-error'), 'Invalid params error should mark exec-error');
    const errText = block1.querySelector('.function-result-error')?.textContent || '';
    assert(
      errText.includes('MCP error -32602: connection_id is required'),
      `Expected verbatim negative MCP error, got: ${errText}`,
    );

    // Timeout & progress formatting on a second card
    const block2 = mountCard('slow_shell', '15');
    const btn2 = block2.querySelector<HTMLButtonElement>('.execute-button')!;
    let rejectSlow!: (err: Error) => void;
    let activeExecId = '';
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: (_name: string, _args: any, opts?: { executionId?: string }) => {
        activeExecId = opts?.executionId || '';
        return new Promise((_res, rej) => { rejectSlow = rej; });
      },
    };
    btn2.click();
    await sleep(30);
    assert(activeExecId, 'Execution ID should be captured');

    useToolStore.getState().updateToolExecutionProgress(activeExecId, { progress: 1, total: 2 });
    const badgeTextEl = block2.querySelector<HTMLElement>('.exec-status-badge .exec-status-text')!;
    assert(badgeTextEl.textContent?.includes('50%'), `Expected 50% progress in badge, got: ${badgeTextEl.textContent}`);

    const longMsg = 'A'.repeat(60);
    useToolStore.getState().updateToolExecutionProgress(activeExecId, { progress: 2, total: 2, message: longMsg });
    assert(badgeTextEl.textContent?.includes('\u2026'), `Expected truncated progress message, got: ${badgeTextEl.textContent}`);

    rejectSlow(new Error('MCP error -32001: Request timed out'));
    await sleep(60);
    assert(block2.classList.contains('exec-timed-out'), 'MCP -32001 should transition card to exec-timed-out');
    assert(badgeTextEl.closest('.exec-status-badge')?.getAttribute('data-status') === 'timed_out', 'Badge status should be timed_out');
  });

  // Test 7: History panel paramsOmitted stays disabled when lifecycle settles via onSettled
  await runTest('History reExecuteBtn with paramsOmitted remains disabled when onSettled runs', async () => {
    const block = mountCard('large_tool', '16');
    const historyPanel = createHistoryPanel(block as HTMLDivElement, '16', 'sig-16');
    updateHistoryPanel(
      historyPanel,
      {
        functionName: 'large_tool',
        callId: '16',
        contentSignature: 'sig-16',
        executedAt: Date.now(),
        params: {},
        paramsOmitted: true,
      },
      { isReady: () => true, callTool: async () => ({ ok: true }) },
    );
    const reExecBtn = historyPanel.querySelector<HTMLButtonElement>('.function-reexecute-button')!;
    assert(reExecBtn.disabled, 'reExecuteBtn must start disabled when paramsOmitted=true');

    const execId = useToolStore.getState().startToolExecution('large_tool', {}, { callId: '16' });
    bindCardExecutionLifecycle(block, execId, {
      executeButton: reExecBtn,
      onSettled: () => {
        // Intentionally preserve disabled state for paramsOmitted
      },
    });
    useToolStore.getState().completeToolExecution(execId, { ok: true }, 'succeeded');
    assert(reExecBtn.disabled, 'executionLifecycle must NOT override disabled=true when caller handles onSettled');
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
