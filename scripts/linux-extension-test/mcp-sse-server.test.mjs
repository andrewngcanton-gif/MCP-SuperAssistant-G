// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { READ_TOOL_NAME, SEARCH_TOOL_NAME, startTestMcpServer } from './mcp-sse-server.mjs';
import { extensionIdForPath, extractZipToEmptyDir, waitForLoadedExtension } from './run.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../..');
const chromeRequire = createRequire(path.join(repoRoot, 'chrome-extension/package.json'));
const { Client } = chromeRequire('@modelcontextprotocol/sdk/client/index.js');
const { SSEClientTransport } = chromeRequire('@modelcontextprotocol/sdk/client/sse.js');

test('extension discovery selects the ZIP extension when unrelated background workers appear first', async () => {
  // This path/ID pair was observed in the real Ubuntu Chrome acceptance run.
  assert.equal(extensionIdForPath('/tmp/mcp-sa-zip-extract-KX3iHG', undefined, 'linux'), 'gfecicbogcdagjfdbiongohlpmdlgjbo');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-extension-discovery-'));
  try {
    const manifestKey = Buffer.from('acceptance-extension-public-key').toString('base64');
    fs.writeFileSync(path.join(root, 'manifest.json'), JSON.stringify({ key: manifestKey }));
    const expectedId = extensionIdForPath(root, manifestKey);
    const unrelatedId = 'admccjkmockfdflocgggjfgdacdodkdf';
    const cdp = { send: async () => ({ targetInfos: [
      { type: 'service_worker', url: `chrome-extension://${unrelatedId}/background.js` },
      { type: 'service_worker', url: `chrome-extension://${expectedId}/background.js` },
    ] }) };
    const found = await waitForLoadedExtension(cdp, root, root, () => '', 1000);
    assert.equal(found.extId, expectedId);
    assert.notEqual(found.extId, unrelatedId);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local SSE MCP verification server separates protocol counts from read-only tool calls and isolates body marker', async () => {
  const logFile = path.join(os.tmpdir(), `mcp-sse-server-test-${Date.now()}.ndjson`);
  const server = await startTestMcpServer({ port: 0, quiet: true, logFile });
  const client = new Client({ name: 'unit-test-client', version: '1.0.0' });
  const transport = new SSEClientTransport(new URL(server.uri));

  try {
    assert.match(server.uri, /^http:\/\/127\.0\.0\.1:\d+\/sse$/);
    assert.ok(fs.existsSync(server.sampleFilePath));

    const preflight = await fetch(server.uri, {
      method: 'OPTIONS',
      headers: { Origin: 'chrome-extension://test', 'Access-Control-Request-Headers': 'mcp-protocol-version' },
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get('access-control-allow-headers'), /mcp-protocol-version/i);

    await client.connect(transport);
    const { tools } = await client.listTools();
    const toolNames = tools.map(t => t.name);
    assert.deepEqual(toolNames, [SEARCH_TOOL_NAME, READ_TOOL_NAME]);

    const searchResult = await client.callTool({ name: SEARCH_TOOL_NAME, arguments: {} });
    const searchText = searchResult.content.map(c => c.text).join('\n');
    assert.ok(!searchText.includes(server.bodyMarker), 'search_test_files must never leak the body marker');
    const parsed = JSON.parse(searchText);
    assert.deepEqual(parsed.files, [server.sampleFilename]);

    const readResult = await client.callTool({
      name: READ_TOOL_NAME,
      arguments: { filename: parsed.files[0] },
    });
    const readText = readResult.content.map(c => c.text).join('\n');
    assert.ok(readText.includes(server.bodyMarker), 'read_test_file must return the exact body marker');

    await assert.rejects(
      () => client.callTool({ name: READ_TOOL_NAME, arguments: { filename: '../package.json' } }),
      /plain filename/i,
    );

    const stats = server.getStats();
    assert.equal(stats.handshakes, 1);
    assert.equal(stats.toolListRequests, 1);
    assert.equal(stats.toolCounts[SEARCH_TOOL_NAME], 1);
    assert.equal(stats.toolCounts[READ_TOOL_NAME], 1);
    assert.equal(stats.totalBusinessToolCalls, 2);

    const statsRes = await fetch(server.statsUrl);
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.equal(statsJson.toolCounts[READ_TOOL_NAME], 1);
    assert.ok(!JSON.stringify(statsJson).includes(server.bodyMarker));

    const logText = fs.readFileSync(logFile, 'utf8');
    assert.ok(logText.includes('"kind":"handshake"'));
    assert.ok(logText.includes('"kind":"tools_list"'));
    assert.ok(logText.includes('"kind":"tool_call"'));
  } finally {
    await transport.close().catch(() => {});
    await client.close().catch(() => {});
    const tempDir = server.tempDir;
    await server.close();
    assert.equal(fs.existsSync(tempDir), false, 'temp directory should be cleaned up on close');
    fs.rmSync(logFile, { force: true });
  }
});

test('extractZipToEmptyDir extracts stored/deflated entries and rejects path traversal', () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-zip-unit-'));
  try {
    const buildMinimalZip = (entryName, payloadBuf) => {
      const nameBuf = Buffer.from(entryName, 'utf8');
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0, 8);
      local.writeUInt32LE(payloadBuf.length, 18);
      local.writeUInt32LE(payloadBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);

      const cd = Buffer.alloc(46 + nameBuf.length);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0, 10);
      cd.writeUInt32LE(payloadBuf.length, 20);
      cd.writeUInt32LE(payloadBuf.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(0, 42);
      nameBuf.copy(cd, 46);

      const cdOffset = local.length + payloadBuf.length;
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0);
      eocd.writeUInt16LE(1, 8);
      eocd.writeUInt16LE(1, 10);
      eocd.writeUInt32LE(cd.length, 12);
      eocd.writeUInt32LE(cdOffset, 16);
      return Buffer.concat([local, payloadBuf, cd, eocd]);
    };

    const goodZip = path.join(work, 'good.zip');
    const dest = path.join(work, 'out');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(goodZip, buildMinimalZip('manifest.json', Buffer.from('{"manifest_version":3}', 'utf8')));
    const count = extractZipToEmptyDir(goodZip, dest);
    assert.equal(count, 1);
    assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), '{"manifest_version":3}');

    const evilZip = path.join(work, 'evil.zip');
    const dest2 = path.join(work, 'out2');
    fs.mkdirSync(dest2, { recursive: true });
    fs.writeFileSync(evilZip, buildMinimalZip('../escape.txt', Buffer.from('nope', 'utf8')));
    assert.throws(() => extractZipToEmptyDir(evilZip, dest2), /Unsafe ZIP entry path/);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
