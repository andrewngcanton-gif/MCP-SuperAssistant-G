// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test chrome-extension/src/mcpclient/toolErrorMeta.test.ts
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { classifyThrownToolError } from '@extension/shared';

interface Loopback {
  url: string;
  close: () => Promise<void>;
}

const startLoopback = async (): Promise<Loopback> => {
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
      const reply = (status: number, payload: unknown, contentType = 'application/json') => {
        res.writeHead(status, { 'Content-Type': contentType });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      };

      if (message.method === 'initialize') {
        reply(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'loopback', version: '1.0.0' },
          },
        });
        return;
      }
      if (message.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (message.method === 'tools/call') {
        if (message.params?.name === 'proxied_invalid_args') {
          const body = JSON.stringify({
            jsonrpc: '2.0', id: 1859, error: { code: -32602, message: 'unknown field project_id' },
          });
          reply(200, {
            jsonrpc: '2.0', id: message.id,
            error: { code: 400, message: `Streamable HTTP error: Error POSTing to endpoint: ${body}` },
          });
          return;
        }
        if (message.params?.name === 'application_400') {
          reply(400, { error: { code: -32602, message: 'application validation failed' } });
          return;
        }
        if (message.params?.name === 'invalid_args') {
          reply(400, {
            jsonrpc: '2.0',
            id: message.id,
            error: {
              code: -32602,
              message: 'Input validation error: expected project, received project_id',
              data: { expected: { project: 'string' } },
            },
          });
          return;
        }
        if (message.params?.name === 'plain_400') {
          reply(400, 'Bad Request', 'text/plain');
          return;
        }
        reply(200, {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            content: [{ type: 'text', text: 'Unknown tool 400 invalid arguments' }],
            isError: false,
          },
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
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(err => (err ? reject(err) : resolve())),
      ),
  };
};

const callLoopback = async (toolName: string): Promise<unknown> => {
  const loopback = await startLoopback();
  const transport = new StreamableHTTPClientTransport(new URL(loopback.url));
  const client = new Client({ name: 'tool-error-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await client.callTool({ name: toolName, arguments: { project_id: '~p1' } });
  } catch (error) {
    throw error;
  } finally {
    try {
      await client.close();
    } finally {
      await loopback.close();
    }
  }
};

test('SDK Streamable HTTP 400 with an outer JSON-RPC -32602 is classified as invalid_params', async () => {
  let caught: unknown;
  try {
    await callLoopback('invalid_args');
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, 'the SDK transport must reject the 400 call');
  const meta = classifyThrownToolError(caught);
  assert.deepEqual(meta, {
    kind: 'invalid_params',
    source: 'http',
    code: -32602,
    httpStatus: 400,
  });
});

test('unrelated Streamable HTTP 400 is not classified as invalid_params', async () => {
  let caught: unknown;
  try {
    await callLoopback('plain_400');
  } catch (error) {
    caught = error;
  }
  const meta = classifyThrownToolError(caught);
  assert.equal(meta?.kind, 'other');
  assert.notEqual(meta?.kind, 'invalid_params');
});

test('a proxy-forwarded Streamable HTTP invalid-params error keeps the inner RPC code', async () => {
  await assert.rejects(callLoopback('proxied_invalid_args'), error => {
    assert.ok(error instanceof McpError && error.code === 400);
    assert.deepEqual(classifyThrownToolError(error), {
      kind: 'invalid_params', source: 'http', code: -32602, httpStatus: 400,
    });
    return true;
  });
});

test('an HTTP application error using the same number outside JSON-RPC stays a regular 400', async () => {
  await assert.rejects(callLoopback('application_400'), error => {
    assert.equal(classifyThrownToolError(error)?.kind, 'other');
    return true;
  });
});

test('a successful result whose text mentions Unknown tool/400 is not an error classification', async () => {
  const result: any = await callLoopback('success_with_error_text');
  assert.equal(result?.isError, false);
  assert.match(result?.content?.[0]?.text ?? '', /Unknown tool 400 invalid arguments/);
});

test('a direct McpError -32602 is classified without any text heuristics', () => {
  assert.deepEqual(classifyThrownToolError(new McpError(-32602, 'Invalid arguments')), {
    kind: 'invalid_params',
    source: 'mcp',
    code: -32602,
  });
});
