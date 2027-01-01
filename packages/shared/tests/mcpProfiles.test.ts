// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isLoopbackUrl,
  isNonLoopbackHttpWithCredentials,
  validateProfileConfig,
  type HttpHeaderEntry,
  type McpTransportType,
} from '../lib/mcpProfiles.js';

const enabledHeader = (key: string, value = 'secret'): HttpHeaderEntry => ({
  id: `hdr-${key || 'empty'}`,
  key,
  value,
  enabled: true,
});

const disabledHeader = (key: string, value = 'secret'): HttpHeaderEntry => ({
  id: `hdr-disabled-${key}`,
  key,
  value,
  enabled: false,
});

test('validateProfileConfig validates URL format, trimming, transport schemes, and websocket header convention', () => {
  const invalidCases: Array<{ label: string; uri: string; transportType: McpTransportType }> = [
    { label: 'empty URL', uri: '', transportType: 'sse' },
    { label: 'whitespace-only URL', uri: '   \t\n  ', transportType: 'streamable-http' },
    { label: 'malformed URL', uri: 'not-a-valid-url', transportType: 'sse' },
    { label: 'sse rejects ws://', uri: 'ws://example.com/mcp', transportType: 'sse' },
    { label: 'sse rejects wss://', uri: 'wss://example.com/mcp', transportType: 'sse' },
    { label: 'sse rejects ftp://', uri: 'ftp://example.com/mcp', transportType: 'sse' },
    { label: 'streamable-http rejects ws://', uri: 'ws://example.com/mcp', transportType: 'streamable-http' },
    { label: 'streamable-http rejects wss://', uri: 'wss://example.com/mcp', transportType: 'streamable-http' },
    { label: 'streamable-http rejects ftp://', uri: 'ftp://example.com/mcp', transportType: 'streamable-http' },
    { label: 'websocket rejects http://', uri: 'http://example.com/mcp', transportType: 'websocket' },
    { label: 'websocket rejects https://', uri: 'https://example.com/mcp', transportType: 'websocket' },
  ];

  for (const tc of invalidCases) {
    const res = validateProfileConfig({ uri: tc.uri, transportType: tc.transportType });
    assert.equal(res.ok, false, `expected ok: false for ${tc.label}`);
  }

  const validCases: Array<{
    label: string;
    uri: string;
    expectedUri: string;
    transportType: McpTransportType;
  }> = [
    {
      label: 'trims surrounding whitespace on valid URL',
      uri: '  https://example.com/mcp  ',
      expectedUri: 'https://example.com/mcp',
      transportType: 'streamable-http',
    },
    {
      label: 'sse accepts http://',
      uri: 'http://localhost:3006/sse',
      expectedUri: 'http://localhost:3006/sse',
      transportType: 'sse',
    },
    {
      label: 'sse accepts https://',
      uri: 'https://example.com/sse',
      expectedUri: 'https://example.com/sse',
      transportType: 'sse',
    },
    {
      label: 'streamable-http accepts http://',
      uri: 'http://localhost:3006/mcp',
      expectedUri: 'http://localhost:3006/mcp',
      transportType: 'streamable-http',
    },
    {
      label: 'streamable-http accepts https://',
      uri: 'https://example.com/mcp',
      expectedUri: 'https://example.com/mcp',
      transportType: 'streamable-http',
    },
    {
      label: 'websocket accepts ws://',
      uri: 'ws://localhost:3006/ws',
      expectedUri: 'ws://localhost:3006/ws',
      transportType: 'websocket',
    },
    {
      label: 'websocket accepts wss://',
      uri: 'wss://example.com/ws',
      expectedUri: 'wss://example.com/ws',
      transportType: 'websocket',
    },
  ];

  for (const tc of validCases) {
    const res = validateProfileConfig({ uri: tc.uri, transportType: tc.transportType });
    assert.equal(res.ok, true, `expected ok: true for ${tc.label}`);
    if (res.ok) {
      assert.equal(res.uri, tc.expectedUri, `uri mismatch for ${tc.label}`);
    }
  }

  // WebSocket convention: bearerToken and custom headers do not cause an error and yield headers: undefined
  const wsWithCreds = validateProfileConfig({
    uri: '  wss://example.com/ws  ',
    transportType: 'websocket',
    bearerToken: 'secret-token',
    headers: [enabledHeader('X-Api-Key', 'abc123')],
  });
  assert.equal(wsWithCreds.ok, true, 'websocket with bearerToken and custom headers must still succeed');
  if (wsWithCreds.ok) {
    assert.equal(wsWithCreds.uri, 'wss://example.com/ws');
    assert.equal(wsWithCreds.headers, undefined);
  }
});

test('isNonLoopbackHttpWithCredentials flags only plaintext non-loopback HTTP profiles with active credentials', () => {
  const cases: Array<{
    label: string;
    input: Parameters<typeof isNonLoopbackHttpWithCredentials>[0];
    expected: boolean;
  }> = [
    {
      label: 'remote http with non-empty bearerToken',
      input: { uri: 'http://example.com/mcp', transportType: 'streamable-http', bearerToken: 'tok_123' },
      expected: true,
    },
    {
      label: 'remote http with enabled non-empty custom header',
      input: {
        uri: 'http://example.com/mcp',
        transportType: 'sse',
        headers: [enabledHeader('X-API-Key', 'val')],
      },
      expected: true,
    },
    {
      label: 'https with bearerToken and custom header',
      input: {
        uri: 'https://example.com/mcp',
        transportType: 'streamable-http',
        bearerToken: 'tok_123',
        headers: [enabledHeader('X-API-Key', 'val')],
      },
      expected: false,
    },
    {
      label: 'loopback localhost http with credentials',
      input: {
        uri: 'http://localhost:3006/sse',
        transportType: 'sse',
        bearerToken: 'tok_123',
        headers: [enabledHeader('X-API-Key', 'val')],
      },
      expected: false,
    },
    {
      label: 'loopback 127.0.0.1 http with credentials',
      input: {
        uri: 'http://127.0.0.1:3006/sse',
        transportType: 'sse',
        bearerToken: 'tok_123',
        headers: [enabledHeader('X-API-Key', 'val')],
      },
      expected: false,
    },
    {
      label: 'loopback IPv6 [::1] http with credentials',
      input: {
        uri: 'http://[::1]:3006/sse',
        transportType: 'sse',
        bearerToken: 'tok_123',
        headers: [enabledHeader('X-API-Key', 'val')],
      },
      expected: false,
    },
    {
      label: 'remote http with no token and only disabled header',
      input: {
        uri: 'http://example.com/mcp',
        transportType: 'streamable-http',
        headers: [disabledHeader('X-API-Key', 'val')],
      },
      expected: false,
    },
    {
      label: 'remote http with no token and only empty-key enabled header',
      input: {
        uri: 'http://example.com/mcp',
        transportType: 'streamable-http',
        headers: [enabledHeader('   ', 'val')],
      },
      expected: false,
    },
    {
      label: 'websocket transport with ws:// and bearerToken',
      input: {
        uri: 'ws://example.com/mcp',
        transportType: 'websocket',
        bearerToken: 'tok_123',
      },
      expected: false,
    },
  ];

  for (const tc of cases) {
    assert.equal(isNonLoopbackHttpWithCredentials(tc.input), tc.expected, tc.label);
  }
});

test('isLoopbackUrl distinguishes exact loopback hosts from spoofs, remote hosts, and invalid URLs', () => {
  const cases: Array<{ uri: string; expected: boolean }> = [
    { uri: 'http://localhost:3006/sse', expected: true },
    { uri: 'http://127.0.0.1:3006/mcp', expected: true },
    { uri: 'http://[::1]:3006/mcp', expected: true },
    { uri: 'ws://localhost:3006', expected: true },
    { uri: 'http://localhost.example.com/mcp', expected: false },
    { uri: 'https://127.0.0.1.nip.io/mcp', expected: false },
    { uri: 'https://example.com/mcp', expected: false },
    { uri: 'not a url', expected: false },
  ];

  for (const tc of cases) {
    assert.equal(isLoopbackUrl(tc.uri), tc.expected, `isLoopbackUrl(${JSON.stringify(tc.uri)})`);
  }
});
