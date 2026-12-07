// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { attachRemoteToolCallErrorMeta } from './tool-call-error.js';

const streamable400 = (): McpError => {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    error: { code: -32602, message: 'invalid arguments', data: { expected: 'project' } },
  });
  return new McpError(400, `Streamable HTTP error: Error POSTing to endpoint: ${body}`);
};

test('a remote mcp:call-tool SDK 400 gets authoritative invalid-params metadata', () => {
  const error = streamable400() as McpError & { toolErrorMeta?: any };
  attachRemoteToolCallErrorMeta(error, false);
  assert.deepEqual(error.toolErrorMeta, {
    kind: 'invalid_params',
    source: 'http',
    code: -32602,
    httpStatus: 400,
  });
});

test('a local browser_* error never receives remote tool recovery classification', () => {
  const error = streamable400() as McpError & { toolErrorMeta?: any };
  attachRemoteToolCallErrorMeta(error, true);
  assert.equal(error.toolErrorMeta, undefined);
});

test('a direct McpError -32602 remains classified on the remote tool boundary', () => {
  const error = new McpError(-32602, 'invalid arguments') as McpError & { toolErrorMeta?: any };
  attachRemoteToolCallErrorMeta(error, false);
  assert.deepEqual(error.toolErrorMeta, { kind: 'invalid_params', source: 'mcp', code: -32602 });
});
