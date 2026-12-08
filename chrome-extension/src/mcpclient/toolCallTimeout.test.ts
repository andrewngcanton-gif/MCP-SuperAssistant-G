// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test chrome-extension/src/mcpclient/toolCallTimeout.test.ts
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  MCP_HEALTH_PING_TIMEOUT_MS,
  MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS,
  MCP_TOOL_CALL_SETTLE_TIMEOUT_MS,
  MCP_TOOL_CALL_TIMEOUT_MS,
} from '@extension/shared';
import { CONNECTION_DEFAULTS, GLOBAL_DEFAULTS } from './config/defaults.js';
import { DEFAULT_CLIENT_CONFIG } from './types/config.js';
import { SSEPlugin } from './plugins/sse/SSEPlugin.js';
import { StreamableHttpPlugin } from './plugins/streamable-http/StreamableHttpPlugin.js';
import { WebSocketPlugin } from './plugins/websocket/WebSocketPlugin.js';

interface DelayedLoopback {
  url: string;
  close: () => Promise<void>;
}

const startDelayedLoopback = async (): Promise<DelayedLoopback> => {
  const activeTimers = new Set<NodeJS.Timeout>();
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      let message: any;
      try {
        message = JSON.parse(body);
      } catch {
        res.writeHead(400).end();
        return;
      }

      const reply = (status: number, payload: unknown) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (message.method === 'initialize') {
        reply(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'delayed-loopback', version: '1.0.0' },
          },
        });
        return;
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (message.method === 'tools/call') {
        const delayMs = Number(message.params?.arguments?.delayMs ?? 0);
        const timer = setTimeout(() => {
          activeTimers.delete(timer);
          reply(200, {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: `completed after ${delayMs}ms` }],
              isError: false,
            },
          });
        }, delayMs);
        activeTimers.add(timer);
        res.on('close', () => {
          if (!res.writableEnded) {
            clearTimeout(timer);
            activeTimers.delete(timer);
          }
        });
        return;
      }
      reply(404, {});
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('loopback server has no port');
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
    },
  };
};

test('shared tool-call timeouts are strictly layered from SDK to bridge to auto-exec queue', () => {
  assert.equal(MCP_TOOL_CALL_TIMEOUT_MS, 120_000);
  assert.ok(
    MCP_TOOL_CALL_TIMEOUT_MS + MCP_HEALTH_PING_TIMEOUT_MS < MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS,
    'bridge must leave time for the health ping before the background returns the SDK error',
  );
  assert.ok(
    MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS < MCP_TOOL_CALL_SETTLE_TIMEOUT_MS,
    'serial queue settle timeout must exceed bridge timeout',
  );

  assert.equal(GLOBAL_DEFAULTS.timeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(CONNECTION_DEFAULTS.sse.readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(CONNECTION_DEFAULTS['streamable-http'].readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(CONNECTION_DEFAULTS.websocket.readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(DEFAULT_CLIENT_CONFIG.global.timeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(DEFAULT_CLIENT_CONFIG.plugins.sse?.readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(DEFAULT_CLIENT_CONFIG.plugins['streamable-http']?.readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(DEFAULT_CLIENT_CONFIG.plugins.websocket?.readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(new SSEPlugin().getDefaultConfig().readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(new StreamableHttpPlugin().getDefaultConfig().readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
  assert.equal(new WebSocketPlugin().getDefaultConfig().readTimeout, MCP_TOOL_CALL_TIMEOUT_MS);
});

test('StreamableHttpPlugin enforces configured readTimeout on real SDK callTool requests', async () => {
  const loopback = await startDelayedLoopback();
  const plugin = new StreamableHttpPlugin();
  await plugin.initialize({ readTimeout: 350 });
  const transport = await plugin.connect(loopback.url);
  const client = new Client({ name: 'timeout-test', version: '1.0.0' }, { capabilities: {} });

  try {
    await client.connect(transport);

    const fastResult = await plugin.callTool(client, 'slow_tool', { delayMs: 10 });
    assert.equal(fastResult.content[0].text, 'completed after 10ms');

    await assert.rejects(
      () => plugin.callTool(client, 'slow_tool', { delayMs: 1200 }),
      (error: unknown) => {
        assert.ok(error instanceof McpError, `Expected McpError, got ${String(error)}`);
        assert.equal(error.code, ErrorCode.RequestTimeout);
        assert.deepEqual(error.data, { timeout: 350 });
        return true;
      },
    );
  } finally {
    try {
      await client.close();
    } finally {
      await plugin.disconnect();
      await loopback.close();
    }
  }
});

test('SSEPlugin and WebSocketPlugin forward readTimeout as SDK callTool request options', async () => {
  const recorded: Array<{ name: string; options: unknown }> = [];
  const fakeClient = {
    callTool: async (params: { name: string }, _schema: unknown, options: unknown) => {
      recorded.push({ name: params.name, options });
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  } as unknown as Client;

  const sse = new SSEPlugin();
  await sse.initialize({});
  (sse as any).transport = {};
  await sse.callTool(fakeClient, 'sse_default', {});

  await sse.initialize({ readTimeout: 45_000 });
  await sse.callTool(fakeClient, 'sse_custom', {});

  const ws = new WebSocketPlugin();
  await ws.initialize({});
  (ws as any).transport = {};
  await ws.callTool(fakeClient, 'ws_default', {});

  await ws.initialize({ readTimeout: 75_000 });
  await ws.callTool(fakeClient, 'ws_custom', {});

  assert.deepEqual(recorded, [
    { name: 'sse_default', options: { timeout: MCP_TOOL_CALL_TIMEOUT_MS } },
    { name: 'sse_custom', options: { timeout: 45_000 } },
    { name: 'ws_default', options: { timeout: MCP_TOOL_CALL_TIMEOUT_MS } },
    { name: 'ws_custom', options: { timeout: 75_000 } },
  ]);
});
