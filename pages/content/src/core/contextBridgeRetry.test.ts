// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/core/contextBridgeRetry.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ContextBridge,
  isUndeliveredIpcError,
  type ContextBridgeError,
} from './context-bridge';

type SendMessageHandler = (
  message: any,
  callback: (response?: any) => void,
  setLastError: (err?: { message: string }) => void,
) => void;

const withMockChrome = async (
  handler: SendMessageHandler,
  fn: (bridge: ContextBridge) => Promise<void>,
): Promise<void> => {
  const originalChrome = (globalThis as any).chrome;
  const runtime: any = {
    id: 'test-extension-id',
    lastError: undefined,
    getManifest: () => ({ version: '0.2.8' }),
    onMessage: { addListener: () => {} },
    sendMessage: (message: any, callback?: (response?: any) => void) => {
      runtime.lastError = undefined;
      if (!callback) return;
      handler(message, response => {
        callback(response);
        runtime.lastError = undefined;
      }, err => {
        runtime.lastError = err;
      });
    },
  };
  (globalThis as any).chrome = { runtime };

  const bridge = new ContextBridge({ maxRetries: 3, retryDelay: 5 });
  bridge.initialize();
  try {
    await fn(bridge);
  } finally {
    bridge.cleanup();
    if (originalChrome === undefined) {
      delete (globalThis as any).chrome;
    } else {
      (globalThis as any).chrome = originalChrome;
    }
  }
};

test('isUndeliveredIpcError retries once on cold-start Receiving end does not exist and succeeds', async () => {
  let calls = 0;
  await withMockChrome(
    (_message, callback, setLastError) => {
      calls++;
      if (calls === 1) {
        setLastError({ message: 'Could not establish connection. Receiving end does not exist.' });
        callback(undefined);
        return;
      }
      callback({ success: true, payload: { ok: true } });
    },
    async bridge => {
      const result = await bridge.sendMessage(
        'background',
        'mcp:call-tool',
        { toolName: 'run_shell', args: {} },
        { timeout: 100, retries: 1, shouldRetry: isUndeliveredIpcError },
      );
      assert.deepEqual(result, { ok: true });
      assert.equal(calls, 2);
    },
  );
});

test('mcp:call-tool with isUndeliveredIpcError never retries on timeout', async () => {
  let calls = 0;
  await withMockChrome(
    () => {
      calls++;
      // Intentionally never invoke callback to trigger bridge timeout.
    },
    async bridge => {
      await assert.rejects(
        () =>
          bridge.sendMessage(
            'background',
            'mcp:call-tool',
            { toolName: 'run_shell', args: {} },
            { timeout: 30, retries: 1, shouldRetry: isUndeliveredIpcError },
          ),
        (error: unknown) => {
          const bridgeErr = error as ContextBridgeError;
          assert.equal(bridgeErr.bridgeErrorKind, 'timeout');
          assert.match(bridgeErr.message, /Message timeout after 30ms/);
          return true;
        },
      );
      assert.equal(calls, 1, 'timed-out tool calls must not be re-dispatched');
    },
  );
});

test('response.error text mimicking an IPC error is tagged response_error and never retried', async () => {
  let calls = 0;
  await withMockChrome(
    (_message, callback) => {
      calls++;
      callback({
        success: false,
        error: 'Chrome runtime error: Could not establish connection. Receiving end does not exist.',
      });
    },
    async bridge => {
      await assert.rejects(
        () =>
          bridge.sendMessage(
            'background',
            'mcp:call-tool',
            { toolName: 'run_shell', args: {} },
            { timeout: 100, retries: 1, shouldRetry: isUndeliveredIpcError },
          ),
        (error: unknown) => {
          assert.equal((error as ContextBridgeError).bridgeErrorKind, 'response_error');
          return true;
        },
      );
      assert.equal(calls, 1);
    },
  );
});

test('ambiguous port-closed IPC error is not retried for tool calls', async () => {
  let calls = 0;
  await withMockChrome(
    (_message, callback, setLastError) => {
      calls++;
      setLastError({ message: 'The message port closed before a response was received.' });
      callback(undefined);
    },
    async bridge => {
      await assert.rejects(
        () =>
          bridge.sendMessage(
            'background',
            'mcp:call-tool',
            { toolName: 'run_shell', args: {} },
            { timeout: 100, retries: 1, shouldRetry: isUndeliveredIpcError },
          ),
        (error: unknown) => {
          assert.equal((error as ContextBridgeError).bridgeErrorKind, 'ipc_error');
          return true;
        },
      );
      assert.equal(calls, 1, 'port-closed tool call may have already executed and must not retry');
    },
  );
});

test('control messages without shouldRetry keep default retry behavior for transient failures', async () => {
  let calls = 0;
  await withMockChrome(
    (_message, callback, setLastError) => {
      calls++;
      if (calls < 3) {
        setLastError({ message: 'The message port closed before a response was received.' });
        callback(undefined);
        return;
      }
      callback({ success: true, payload: [{ name: 'list_projects' }] });
    },
    async bridge => {
      const tools = await bridge.sendMessage('background', 'mcp:get-tools', { forceRefresh: false }, { timeout: 100 });
      assert.deepEqual(tools, [{ name: 'list_projects' }]);
      assert.equal(calls, 3);
    },
  );
});

test('retries: 0 preserves the original error and toolErrorMeta without wrapping', async () => {
  let calls = 0;
  const meta = { kind: 'other', source: 'http', httpStatus: 400 };
  await withMockChrome(
    (_message, callback) => {
      calls++;
      callback({
        success: false,
        error: 'Plain upstream failure',
        errorMeta: meta,
      });
    },
    async bridge => {
      await assert.rejects(
        () => bridge.sendMessage('background', 'mcp:get-tools', {}, { timeout: 100, retries: 0 }),
        (error: unknown) => {
          const bridgeErr = error as ContextBridgeError;
          assert.equal(bridgeErr.message, 'Plain upstream failure');
          assert.deepEqual(bridgeErr.toolErrorMeta, meta);
          assert.equal(bridgeErr.bridgeErrorKind, 'response_error');
          return true;
        },
      );
      assert.equal(calls, 1);
    },
  );
});
