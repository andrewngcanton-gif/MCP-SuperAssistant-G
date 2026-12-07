// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Bounded integration check for the tool-call error metadata path:
 * background-shaped ResponseMessage -> Chrome message carrier -> production ContextBridge ->
 * production mcpClient.callTool -> schema hint with the same authoritative metadata.
 *
 * The carrier is mocked; both production handlers and the production classifier are used.
 */

import { mcpClient } from '@src/core/mcp-client';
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

async function main(): Promise<void> {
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

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
