// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Bounded integration check for the tool-call error metadata path:
 * background-shaped ResponseMessage -> Chrome message carrier -> production ContextBridge ->
 * production mcpClient.callTool -> schema hint with the same authoritative metadata.
 *
 * The carrier is mocked; both production handlers and the production classifier are used.
 */

import type { McpClient } from '@src/core/mcp-client';
import { eventBus } from '@src/events';
import { useConnectionStore } from '@src/stores/connection.store';
import { useToolStore } from '@src/stores/tool.store';
import { classifyThrownToolError } from '@extension/shared';

declare global {
  interface Window {
    __testResults?: Array<{ name: string; pass: boolean; error?: string }>;
    __testsDone?: boolean;
  }
}

const results: Array<{ name: string; pass: boolean; error?: string }> = [];
const assert = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};

const runTest = async (name: string, fn: () => Promise<void>): Promise<void> => {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (error: any) {
    results.push({ name, pass: false, error: error?.stack || String(error) });
  }
};

const installTool = (): void => {
  useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
  useToolStore.setState(state => ({
    ...state,
    availableTools: [
      {
        name: 'webcodex.run_shell',
        description: 'Run shell',
        schema: JSON.stringify({
          type: 'object',
          properties: { project: { type: 'string' }, command: { type: 'string' } },
          required: ['project', 'command'],
        }),
        input_schema: {
          type: 'object',
          properties: { project: { type: 'string' }, command: { type: 'string' } },
          required: ['project', 'command'],
        },
      },
    ] as any,
    enabledTools: new Set(['webcodex.run_shell']),
    isLoadingEnablement: false,
  }));
};

const makeSdk400 = (): Error => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 7,
    error: {
      code: -32602,
      message: 'Input validation error: invalid arguments; expected project, received project_id',
      data: { expected: { project: 'string' } },
    },
  });
  const error = new Error(`Streamable HTTP error: Error POSTing to endpoint: ${body}`) as Error & { code?: number };
  error.code = 400;
  return error;
};

const callWithResponse = async (
  response: Record<string, any>,
  toolName = 'webcodex.run_shell',
): Promise<{ result?: any; error?: any; calls: number }> => {
  const runtime = (window as any).chrome.runtime;
  const original = runtime.sendMessage;
  let calls = 0;
  runtime.sendMessage = (message: any, callback: (response: any) => void) => {
    if (message?.type !== 'mcp:call-tool') {
      callback({ success: true, payload: {} });
      return;
    }
    calls++;
    callback(response);
  };
  try {
    try {
      const result = await mcpClient.callTool(toolName, { project_id: '~p1', command: 'x' });
      return { result, calls };
    } catch (error) {
      return { error, calls };
    }
  } finally {
    runtime.sendMessage = original;
  }
};

let mcpClient!: McpClient;

type RuntimeMessageListener = (
  message: any,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void,
) => any;

const messageListeners = new Set<RuntimeMessageListener>();

const installDispatchableOnMessageCarrier = (): void => {
  const runtime = (window as any).chrome.runtime;
  runtime.onMessage = {
    addListener: (listener: RuntimeMessageListener) => {
      messageListeners.add(listener);
    },
    removeListener: (listener: RuntimeMessageListener) => {
      messageListeners.delete(listener);
    },
    hasListener: (listener: RuntimeMessageListener) => messageListeners.has(listener),
  };
};

const dispatchBackgroundBroadcast = (type: string, payload: Record<string, any>): void => {
  const runtime = (window as any).chrome.runtime;
  const sender = { id: runtime.id } as chrome.runtime.MessageSender;
  const message = {
    type,
    payload,
    origin: 'background',
    timestamp: Date.now(),
  };
  for (const listener of Array.from(messageListeners)) {
    listener(message, sender, () => {});
  }
};

const flushMicrotasks = async (ticks = 4): Promise<void> => {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
};

const resetBridgeTestStores = (): void => {
  useConnectionStore.setState(state => ({
    ...state,
    status: 'disconnected',
    error: null,
    isReconnecting: false,
    profiles: [],
    activeProfileId: null,
    activeRevision: null,
    latchedError: null,
    serverConfig: {
      ...state.serverConfig,
      uri: 'http://localhost:3006/sse',
      connectionType: 'sse',
    },
  }));
  useToolStore.setState(state => ({
    ...state,
    availableTools: [],
    enabledTools: new Set<string>(),
    catalogListVerified: false,
    catalogRevision: 0,
    isRefreshingCatalog: false,
  }));
  (mcpClient as any).inFlightToolsFetch = null;
  (mcpClient as any).inFlightToolsRevision = null;
};

async function main(): Promise<void> {
  installDispatchableOnMessageCarrier();
  const runtime = (window as any).chrome.runtime;
  const originalBootSend = runtime.sendMessage;
  let resolveBootInitialState!: () => void;
  const bootInitialStateDone = new Promise<void>(resolve => {
    resolveBootInitialState = resolve;
  });
  runtime.sendMessage = (message: any, callback?: (response?: any) => void) => {
    runtime.lastError = undefined;
    if (typeof callback !== 'function') return;
    if (message?.type === 'mcp:get-connection-status') {
      callback({ success: true, payload: { isConnected: false, status: 'disconnected' } });
      return;
    }
    if (message?.type === 'mcp:get-tools') {
      callback({ success: true, payload: [] });
      resolveBootInitialState();
      return;
    }
    if (message?.type === 'mcp:get-server-config') {
      callback({ success: true, payload: { uri: 'http://localhost:3006/sse', connectionType: 'sse' } });
      return;
    }
    if (message?.type === 'mcp:get-profiles-summary') {
      callback({ success: true, payload: { profiles: [], activeProfileId: null, activeRevision: 0, latchedError: null } });
      return;
    }
    callback({ success: true, payload: {} });
  };
  try {
    const [{ mcpClient: loadedClient }] = await Promise.all([
      import('@src/core/mcp-client'),
      import('@src/core/context-bridge'),
    ]);
    mcpClient = loadedClient;
    assert(mcpClient.isReady(), 'mcpClient singleton must initialize on module load');
    assert(messageListeners.size > 0, 'contextBridge must register chrome.runtime.onMessage listener');
    await Promise.race([
      bootInitialStateDone,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Timed out waiting for mcpClient boot requestInitialState')), 3000),
      ),
    ]);
    await flushMicrotasks(8);
  } finally {
    runtime.sendMessage = originalBootSend;
  }
  await runTest('background ResponseMessage errorMeta survives the Chrome carrier and mcpClient schema hint', async () => {
    installTool();
    const raw = makeSdk400();
    const meta = classifyThrownToolError(raw);
    assert(meta?.kind === 'invalid_params', 'the production classifier must classify the SDK-shaped 400');

    const { error, calls } = await callWithResponse({
      type: 'mcp:call-tool:response',
      error: raw.message,
      errorMeta: meta,
      success: false,
      origin: 'background',
      timestamp: Date.now(),
    });

    assert(!!error, 'mcpClient.callTool must reject');
    assert(calls === 1, `invalid_params must not be retried by the message carrier, got ${calls}`);
    assert(error.toolErrorMeta?.kind === 'invalid_params', 'authoritative kind must survive mcpClient');
    assert(error.toolErrorMeta?.code === -32602, 'JSON-RPC code must survive');
    assert(error.toolErrorMeta?.httpStatus === 400, 'HTTP status must survive');
    assert(String(error.message).includes('-32602'), 'native JSON-RPC error must be preserved');
    assert(String(error.message).includes('Expected input_schema'), 'schema hint must be appended with metadata intact');
  });

  await runTest('successful tool text mentioning errors is returned without any recovery classification', async () => {
    installTool();
    const { result, error } = await callWithResponse({
      type: 'mcp:call-tool:response',
      payload: {
        content: [{ type: 'text', text: 'Unknown tool 400 invalid arguments from project stdout' }],
        isError: false,
      },
      success: true,
      origin: 'background',
      timestamp: Date.now(),
    });
    assert(!error, 'successful text must not reject');
    assert(String(result?.content?.[0]?.text).includes('Unknown tool 400'), 'success text must be preserved');
  });

  await runTest('browser tool errors are not classified from their message text', async () => {
    installTool();
    const raw = makeSdk400();
    const { error } = await callWithResponse(
      {
        type: 'mcp:call-tool:response',
        error: raw.message,
        success: false,
        origin: 'background',
        timestamp: Date.now(),
      },
      'browser_read_tab',
    );
    assert(!!error, 'browser tool error must reject');
    assert(!error.toolErrorMeta, 'browser tool errors must not receive remote-tool recovery classification');
  });

  await runTest('MCP -32001 request timeout is not retried and does not falsely disconnect the client', async () => {
    installTool();
    const { error, calls } = await callWithResponse({
      type: 'mcp:call-tool:response',
      error: 'MCP error -32001: Request timed out',
      success: false,
      origin: 'background',
      timestamp: Date.now(),
    });
    assert(!!error, 'timeout must reject');
    assert(calls === 1, `timed-out tool call must not be retried, got ${calls}`);
    assert(
      useConnectionStore.getState().status === 'connected',
      `per-call timeout must keep connection connected, got ${useConnectionStore.getState().status}`,
    );
  });

  await runTest('non-400 tool runtime error is not retried and keeps the connection connected', async () => {
    installTool();
    const { error, calls } = await callWithResponse({
      type: 'mcp:call-tool:response',
      error: 'Command exited with code 1',
      success: false,
      origin: 'background',
      timestamp: Date.now(),
    });
    assert(!!error, 'runtime tool error must reject');
    assert(calls === 1, `background-returned tool error must not be retried, got ${calls}`);
    assert(
      useConnectionStore.getState().status === 'connected',
      `runtime tool error must keep connection connected, got ${useConnectionStore.getState().status}`,
    );
  });

  await runTest('HTTP 400 -32602 mentioning timeout_secs and connection keeps the client connected', async () => {
    installTool();
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 9,
      error: {
        code: -32602,
        message: 'invalid arguments: timeout_secs and connection fields are invalid',
      },
    });
    const raw = new Error(`Streamable HTTP error: Error POSTing to endpoint: ${body}`) as Error & { code?: number };
    raw.code = 400;
    const meta = classifyThrownToolError(raw);
    assert(meta?.kind === 'invalid_params', '400 -32602 must classify as invalid_params');

    const { error, calls } = await callWithResponse({
      type: 'mcp:call-tool:response',
      error: raw.message,
      errorMeta: meta,
      success: false,
      origin: 'background',
      timestamp: Date.now(),
    });
    assert(!!error, 'structured 400 must reject');
    assert(calls === 1, `structured 400 must not be retried, got ${calls}`);
    assert(
      useConnectionStore.getState().status === 'connected',
      `structured 400 mentioning timeout_secs/connection must keep connection connected, got ${useConnectionStore.getState().status}`,
    );
  });

  await runTest('undelivered MV3 IPC wake-up error retries mcp:call-tool once and succeeds', async () => {
    installTool();
    const runtime = (window as any).chrome.runtime;
    const originalSend = runtime.sendMessage;
    let calls = 0;
    runtime.sendMessage = (message: any, callback: (response?: any) => void) => {
      if (message?.type !== 'mcp:call-tool') {
        runtime.lastError = undefined;
        callback({ success: true, payload: {} });
        return;
      }
      calls++;
      if (calls === 1) {
        runtime.lastError = { message: 'Could not establish connection. Receiving end does not exist.' };
        callback(undefined);
        runtime.lastError = undefined;
        return;
      }
      runtime.lastError = undefined;
      callback({
        type: 'mcp:call-tool:response',
        payload: { content: [{ type: 'text', text: 'woke up ok' }], isError: false },
        success: true,
        origin: 'background',
        timestamp: Date.now(),
      });
    };
    try {
      const result = await mcpClient.callTool('webcodex.run_shell', { project: '~p1', command: 'echo ok' });
      assert(calls === 2, `undelivered IPC cold-start error should retry once (2 attempts), got ${calls}`);
      assert(result?.content?.[0]?.text === 'woke up ok', 'retry should return tool result');
      assert(useConnectionStore.getState().status === 'connected', 'client should remain connected');
    } finally {
      runtime.lastError = undefined;
      runtime.sendMessage = originalSend;
    }
  });

  await runTest('ambiguous port-closed IPC error does not retry mcp:call-tool and does not disconnect', async () => {
    installTool();
    const runtime = (window as any).chrome.runtime;
    const originalSend = runtime.sendMessage;
    let calls = 0;
    runtime.sendMessage = (message: any, callback: (response?: any) => void) => {
      if (message?.type !== 'mcp:call-tool') {
        runtime.lastError = undefined;
        callback({ success: true, payload: {} });
        return;
      }
      calls++;
      runtime.lastError = {
        message: 'A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received',
      };
      callback(undefined);
      runtime.lastError = undefined;
    };
    try {
      let caught: any;
      try {
        await mcpClient.callTool('webcodex.run_shell', { project: '~p1', command: 'echo ok' });
      } catch (error) {
        caught = error;
      }
      assert(!!caught, 'port-closed IPC error must reject');
      assert(calls === 1, `port-closed tool call must not be retried, got ${calls}`);
      assert(
        useConnectionStore.getState().status === 'connected',
        `port-closed IPC error must keep connection connected, got ${useConnectionStore.getState().status}`,
      );
    } finally {
      runtime.lastError = undefined;
      runtime.sendMessage = originalSend;
    }
  });

  await runTest('genuine connection error still marks client disconnected without retrying tool execution', async () => {
    installTool();
    const { error, calls } = await callWithResponse({
      type: 'mcp:call-tool:response',
      error: 'connect ECONNREFUSED 127.0.0.1:3006',
      success: false,
      origin: 'background',
      timestamp: Date.now(),
    });
    assert(!!error, 'ECONNREFUSED must reject');
    assert(calls === 1, `background-returned connection error on tool call must not retry, got ${calls}`);
    assert(
      useConnectionStore.getState().status !== 'connected',
      `ECONNREFUSED should mark client disconnected/error, got ${useConnectionStore.getState().status}`,
    );
  });

  await runTest('control messages like getServerConfig still retry transient IPC failures', async () => {
    installTool();
    const runtime = (window as any).chrome.runtime;
    const originalSend = runtime.sendMessage;
    let calls = 0;
    runtime.sendMessage = (message: any, callback: (response?: any) => void) => {
      if (message?.type !== 'mcp:get-server-config') {
        runtime.lastError = undefined;
        callback({ success: true, payload: {} });
        return;
      }
      calls++;
      if (calls === 1) {
        runtime.lastError = { message: 'The message port closed before a response was received.' };
        callback(undefined);
        runtime.lastError = undefined;
        return;
      }
      runtime.lastError = undefined;
      callback({
        type: 'mcp:get-server-config:response',
        payload: { uri: 'http://localhost:3006/sse', connectionType: 'sse' },
        success: true,
        origin: 'background',
        timestamp: Date.now(),
      });
    };
    try {
      const cfg = await mcpClient.getServerConfig();
      assert(calls === 2, `control message should still retry transient IPC error, got ${calls}`);
      assert(cfg.uri === 'http://localhost:3006/sse', 'control message should return config after retry');
    } finally {
      runtime.lastError = undefined;
      runtime.sendMessage = originalSend;
    }
  });

  await runTest('stale getAvailableTools response never flips catalogListVerified back to true or overwrites newer catalog', async () => {
    const { contextBridge } = await import('@src/core/context-bridge');
    const origSend = (contextBridge as any).sendMessage.bind(contextBridge);
    const pending: Array<{ resolve: (v: any) => void; reject: (err: Error) => void }> = [];
    (contextBridge as any).sendMessage = (target: string, type: string, payload?: any, options?: any) => {
      if (type === 'mcp:get-tools') {
        return new Promise((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      }
      if (type === 'mcp:get-connection-status') {
        return Promise.resolve({ status: 'connected', isConnected: true });
      }
      return origSend(target, type, payload, options);
    };
    try {
      // Reset any in-flight state from prior initialization
      (mcpClient as any).inFlightToolsFetch = null;
      (mcpClient as any).inFlightToolsRevision = null;

      // Case A: invalidateUnknownCatalog occurs mid-flight -> stale response must NOT flip verified=true or overwrite
      useConnectionStore.setState({ status: 'connected' });
      useToolStore.setState({
        availableTools: [{ name: 'initial.tool', description: 'Init', schema: '{}' }],
        catalogListVerified: false,
        catalogRevision: 10,
        isRefreshingCatalog: false,
      });
      const p1 = mcpClient.getAvailableTools(true);
      assert(pending.length === 1, 'expected first mcp:get-tools request');
      useToolStore.getState().invalidateUnknownCatalog();
      assert(useToolStore.getState().catalogRevision === 11, 'catalogRevision must bump on invalidate');
      pending.shift()!.resolve([{ name: 'stale.tool', description: 'Stale' }, { name: '' }, null]);
      await p1;
      assert(useToolStore.getState().catalogListVerified === false, 'stale response must not restore catalogListVerified');
      assert(
        useToolStore.getState().availableTools.map(t => t.name).join(',') === 'initial.tool',
        'stale response must not overwrite store catalog',
      );

      // Case B: handleToolUpdate pushes newer catalog mid-flight -> stale response must NOT overwrite newer catalog
      useToolStore.setState({
        availableTools: [{ name: 'old.tool', description: 'Old', schema: '{}' }],
        catalogListVerified: false,
        catalogRevision: 20,
        isRefreshingCatalog: false,
      });
      const p2 = mcpClient.getAvailableTools(true);
      assert(pending.length === 1, 'expected second mcp:get-tools request');
      (mcpClient as any).handleToolUpdate([{ name: 'fresh.tool', description: 'Fresh' }, { name: '' }]);
      assert(useToolStore.getState().catalogListVerified === true, 'fresh tool update should verify catalog');
      assert(useToolStore.getState().availableTools.map(t => t.name).join(',') === 'fresh.tool', 'fresh catalog stored');
      pending.shift()!.resolve([{ name: 'stale.tool2', description: 'Stale2' }]);
      await p2;
      assert(useToolStore.getState().catalogListVerified === true, 'fresh verification preserved');
      assert(
        useToolStore.getState().availableTools.map(t => t.name).join(',') === 'fresh.tool',
        'stale response must not overwrite fresh handleToolUpdate catalog',
      );

      // Case C: stale rejection after a newer request started must NOT invalidate newer verified catalog
      useToolStore.setState({
        availableTools: [{ name: 'base.tool', description: 'Base', schema: '{}' }],
        catalogListVerified: false,
        catalogRevision: 30,
        isRefreshingCatalog: false,
      });
      const pOld = mcpClient.getAvailableTools(true);
      const oldReq = pending.shift()!;
      useToolStore.getState().invalidateUnknownCatalog();
      const pNew = mcpClient.getAvailableTools(true);
      const newReq = pending.shift()!;
      newReq.resolve([{ name: 'newest.tool', description: 'Newest' }]);
      await pNew;
      assert(useToolStore.getState().catalogListVerified === true, 'newer request verified catalog');
      oldReq.reject(new Error('stale network timeout'));
      let oldFailed = false;
      try { await pOld; } catch { oldFailed = true; }
      assert(oldFailed, 'stale failed request should reject its caller');
      assert(useToolStore.getState().catalogListVerified === true, 'stale rejection must not invalidate newer verified catalog');
      assert(useToolStore.getState().availableTools.map(t => t.name).join(',') === 'newest.tool', 'newer catalog remains intact');
    } finally {
      (contextBridge as any).sendMessage = origSend;
    }
  });

  await runTest('v0.3.7: heartbeat preserves latchedError when omitted and clears it on explicit null', async () => {
    resetBridgeTestStores();
    const rt = (window as any).chrome.runtime;
    const origRuntimeSend = rt.sendMessage;
    let pendingToolsRefresh: Promise<void> | null = null;
    rt.sendMessage = (message: any, callback?: (response?: any) => void) => {
      rt.lastError = undefined;
      if (typeof callback !== 'function') return;
      if (message?.type === 'mcp:get-tools') {
        pendingToolsRefresh = new Promise<void>(resolve => {
          queueMicrotask(() => {
            callback({ success: true, payload: [] });
            resolve();
          });
        });
        return;
      }
      callback({ success: true, payload: {} });
    };
    try {
      dispatchBackgroundBroadcast('connection:status-changed', {
        status: 'error',
        isConnected: false,
        activeProfileId: 'prof-auth',
        activeRevision: 4,
        latchedError: {
          code: 'auth_failed',
          summary: 'Authentication failed (401)',
          profileId: 'prof-auth',
          revision: 4,
          timestamp: Date.now(),
        },
      });

      let conn = useConnectionStore.getState();
      assert(conn.status === 'error', `expected status error, got ${conn.status}`);
      assert(conn.latchedError?.code === 'auth_failed', `expected latchedError auth_failed, got ${conn.latchedError?.code}`);
      assert(conn.error === 'Authentication failed (401)', `expected error summary preserved, got ${conn.error}`);
      assert(conn.activeProfileId === 'prof-auth', `expected activeProfileId prof-auth, got ${conn.activeProfileId}`);
      assert(conn.activeRevision === 4, `expected activeRevision 4, got ${conn.activeRevision}`);

      // Heartbeat omitting latchedError must preserve existing latched error and status
      dispatchBackgroundBroadcast('mcp:heartbeat-response', {
        timestamp: Date.now(),
        isConnected: false,
        activeProfileId: 'prof-auth',
        activeRevision: 4,
      });

      conn = useConnectionStore.getState();
      assert(conn.latchedError?.code === 'auth_failed', 'heartbeat omitting latchedError must not clear latchedError');
      assert(conn.status === 'error', `expected status to remain error, got ${conn.status}`);
      assert(conn.error === 'Authentication failed (401)', `expected error summary to remain intact, got ${conn.error}`);

      // Heartbeat with explicit latchedError: null and isConnected: true must clear latch and restore connected
      dispatchBackgroundBroadcast('mcp:heartbeat-response', {
        timestamp: Date.now(),
        isConnected: true,
        activeProfileId: 'prof-auth',
        activeRevision: 5,
        latchedError: null,
      });

      if (pendingToolsRefresh) {
        await pendingToolsRefresh;
      }
      await flushMicrotasks();

      conn = useConnectionStore.getState();
      assert(conn.latchedError === null, `expected latchedError null, got ${JSON.stringify(conn.latchedError)}`);
      assert(conn.activeRevision === 5, `expected activeRevision 5, got ${conn.activeRevision}`);
      assert(conn.status === 'connected', `expected status connected, got ${conn.status}`);
    } finally {
      rt.lastError = undefined;
      rt.sendMessage = origRuntimeSend;
      resetBridgeTestStores();
    }
  });

  await runTest('v0.3.7: mcp:profiles-updated syncs store, invalidates catalog, and forwards/exempts call-tool identity', async () => {
    resetBridgeTestStores();
    const rt = (window as any).chrome.runtime;
    const origRuntimeSend = rt.sendMessage;
    const capturedCallToolPayloads: Array<Record<string, any>> = [];
    rt.sendMessage = (message: any, callback?: (response?: any) => void) => {
      rt.lastError = undefined;
      if (typeof callback !== 'function') return;
      if (message?.type === 'mcp:call-tool') {
        capturedCallToolPayloads.push(message.payload ?? {});
        callback({
          type: 'mcp:call-tool:response',
          payload: { content: [{ type: 'text', text: 'ok' }], isError: false },
          success: true,
          origin: 'background',
          timestamp: Date.now(),
        });
        return;
      }
      if (message?.type === 'mcp:get-tools') {
        callback({ success: true, payload: [] });
        return;
      }
      callback({ success: true, payload: {} });
    };
    try {
      useConnectionStore.setState(state => ({ ...state, status: 'connected' }));
      useToolStore.setState(state => ({
        ...state,
        availableTools: [
          { name: 'webcodex.run_shell', description: 'Run shell', schema: '{}' },
          { name: 'browser_click', description: 'Click element', schema: '{}' },
        ] as any,
        enabledTools: new Set(['webcodex.run_shell', 'browser_click']),
        catalogListVerified: true,
        catalogRevision: 10,
        isRefreshingCatalog: false,
      }));

      dispatchBackgroundBroadcast('mcp:profiles-updated', {
        activeProfileId: 'prof-b',
        activeRevision: 7,
        latchedError: null,
        profiles: [
          {
            id: 'prof-b',
            name: 'Profile B',
            transportType: 'streamable-http',
            uri: 'https://profile-b.example.com/mcp',
            hasBearerToken: true,
            customHeaderCount: 0,
            hasAuth: true,
            updatedAt: Date.now(),
          },
        ],
      });

      const conn = useConnectionStore.getState();
      assert(conn.activeProfileId === 'prof-b', `expected activeProfileId prof-b, got ${conn.activeProfileId}`);
      assert(conn.activeRevision === 7, `expected activeRevision 7, got ${conn.activeRevision}`);
      assert(conn.profiles.length === 1 && conn.profiles[0].id === 'prof-b', 'profiles list must sync');
      assert(conn.serverConfig.uri === 'https://profile-b.example.com/mcp', `expected uri synced, got ${conn.serverConfig.uri}`);
      assert(conn.serverConfig.connectionType === 'streamable-http', `expected connectionType synced, got ${conn.serverConfig.connectionType}`);

      const tools = useToolStore.getState();
      assert(tools.catalogListVerified === false, 'mcp:profiles-updated must invalidate catalogListVerified');
      assert(tools.catalogRevision > 10, `expected catalogRevision > 10, got ${tools.catalogRevision}`);

      // 1. Default call forwards active store identity
      await mcpClient.callTool('webcodex.run_shell', { command: 'pwd' });
      // 2. Explicit override takes precedence
      await mcpClient.callTool(
        'webcodex.run_shell',
        { command: 'pwd' },
        { expectedProfileId: 'prof-override', expectedRevision: 9 },
      );
      // 3. Local browser_* tool omits expected identity
      await mcpClient.callTool('browser_click', { selector: '#ok' });

      assert(capturedCallToolPayloads.length === 3, `expected 3 call-tool payloads, got ${capturedCallToolPayloads.length}`);
      assert(
        capturedCallToolPayloads[0].expectedProfileId === 'prof-b' && capturedCallToolPayloads[0].expectedRevision === 7,
        `default call must forward prof-b/7, got ${JSON.stringify(capturedCallToolPayloads[0])}`,
      );
      assert(
        capturedCallToolPayloads[1].expectedProfileId === 'prof-override' && capturedCallToolPayloads[1].expectedRevision === 9,
        `override call must forward prof-override/9, got ${JSON.stringify(capturedCallToolPayloads[1])}`,
      );
      assert(
        capturedCallToolPayloads[2].expectedProfileId === undefined &&
          !('expectedProfileId' in capturedCallToolPayloads[2]) &&
          capturedCallToolPayloads[2].expectedRevision === undefined &&
          !('expectedRevision' in capturedCallToolPayloads[2]),
        `browser_* tool must omit expectedProfileId/expectedRevision, got ${JSON.stringify(capturedCallToolPayloads[2])}`,
      );
    } finally {
      rt.lastError = undefined;
      rt.sendMessage = origRuntimeSend;
      resetBridgeTestStores();
    }
  });

  await runTest('v0.3.7: forceReconnect protects busy state and distinguishes latched vs ordinary failure terminal states', async () => {
    resetBridgeTestStores();
    const rt = (window as any).chrome.runtime;
    const origRuntimeSend = rt.sendMessage;
    let nextForceReconnectPayload: Record<string, any> = {};
    let getToolsCalls = 0;
    const emittedEvents: Array<{ status: string; error?: string }> = [];
    const unsub = eventBus.on('connection:status-changed', evt => {
      emittedEvents.push({ status: evt.status, error: evt.error });
    });

    rt.sendMessage = (message: any, callback?: (response?: any) => void) => {
      rt.lastError = undefined;
      if (typeof callback !== 'function') return;
      if (message?.type === 'mcp:force-reconnect') {
        callback({
          type: 'mcp:force-reconnect:response',
          payload: nextForceReconnectPayload,
          success: true,
          origin: 'background',
          timestamp: Date.now(),
        });
        return;
      }
      if (message?.type === 'mcp:get-tools') {
        getToolsCalls++;
        callback({ success: true, payload: [] });
        return;
      }
      callback({ success: true, payload: {} });
    };

    try {
      // Sub-scenario A: busy while connected -> keep connected, isReconnecting false, 0 get-tools calls
      useConnectionStore.setState(state => ({
        ...state,
        status: 'connected',
        isReconnecting: false,
        error: null,
        latchedError: null,
      }));
      nextForceReconnectPayload = { isConnected: false, code: 'busy', error: 'Tool call in progress' };
      const busyResult = await mcpClient.forceReconnect();
      assert(busyResult === false, 'busy forceReconnect must return false');
      assert(useConnectionStore.getState().isReconnecting === false, 'busy forceReconnect must keep isReconnecting false');
      assert(useConnectionStore.getState().status === 'connected', `busy forceReconnect must keep status connected, got ${useConnectionStore.getState().status}`);
      assert(getToolsCalls === 0, `busy forceReconnect must not call mcp:get-tools, got ${getToolsCalls}`);

      // Sub-scenario B: latched auth_failed terminal state -> status error with error summary
      emittedEvents.length = 0;
      nextForceReconnectPayload = { isConnected: false, code: 'auth_failed', error: 'Unauthorized (401)' };
      const authResult = await mcpClient.forceReconnect();
      assert(authResult === false, 'auth_failed forceReconnect must return false');
      assert(
        emittedEvents.some(e => e.status === 'error' && e.error === 'Unauthorized (401)'),
        `expected error status event with Unauthorized (401), got ${JSON.stringify(emittedEvents)}`,
      );
      assert(useConnectionStore.getState().status === 'error', `expected store status error, got ${useConnectionStore.getState().status}`);
      assert(useConnectionStore.getState().error === 'Unauthorized (401)', `expected store error Unauthorized (401), got ${useConnectionStore.getState().error}`);

      // Sub-scenario C: ordinary connection failure (no latchedError) -> status disconnected, store error null
      emittedEvents.length = 0;
      useConnectionStore.setState(state => ({
        ...state,
        status: 'disconnected',
        error: null,
        latchedError: null,
        isReconnecting: false,
      }));
      nextForceReconnectPayload = { isConnected: false, error: 'Connection refused' };
      const plainFailResult = await mcpClient.forceReconnect();
      assert(plainFailResult === false, 'ordinary failed forceReconnect must return false');
      assert(
        emittedEvents.some(e => e.status === 'disconnected' && e.error === 'Connection refused'),
        `expected disconnected status event with Connection refused, got ${JSON.stringify(emittedEvents)}`,
      );
      assert(useConnectionStore.getState().status === 'disconnected', `expected store status disconnected, got ${useConnectionStore.getState().status}`);
      assert(useConnectionStore.getState().error === null, `expected store error null, got ${useConnectionStore.getState().error}`);
    } finally {
      unsub();
      rt.lastError = undefined;
      rt.sendMessage = origRuntimeSend;
      resetBridgeTestStores();
    }
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
