#!/usr/bin/env node
// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '../..');
const chromeRequire = createRequire(path.join(repoRoot, 'chrome-extension/package.json'));

const { Server } = chromeRequire('@modelcontextprotocol/sdk/server/index.js');
const { SSEServerTransport } = chromeRequire('@modelcontextprotocol/sdk/server/sse.js');
const {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} = chromeRequire('@modelcontextprotocol/sdk/types.js');

export const SEARCH_TOOL_NAME = 'search_test_files';
export const READ_TOOL_NAME = 'read_test_file';

const TOOL_DEFINITIONS = [
  {
    name: SEARCH_TOOL_NAME,
    description:
      'Search the temporary verification directory and return matching sample filenames only (never returns file contents).',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional case-insensitive substring filter for filenames.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: READ_TOOL_NAME,
    description: 'Read the text contents of a sample file returned by search_test_files.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: {
          type: 'string',
          description: 'Exact filename returned by search_test_files.',
        },
      },
      required: ['filename'],
      additionalProperties: false,
    },
  },
];

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Accept, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version',
  );
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const maxBytes = 1024 * 1024;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body exceeds 1 MiB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on('error', reject);
  });
}

function isSafeFlatFilename(name) {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..') &&
    path.basename(name) === name
  );
}

export async function startTestMcpServer(options = {}) {
  const requestedPort = Number.isInteger(options.port) ? options.port : Number(options.port ?? 0);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`Invalid port: ${options.port}`);
  }
  const quiet = Boolean(options.quiet);
  const keepTemp = Boolean(options.keepTemp);
  const logFile = options.logFile ? path.resolve(options.logFile) : null;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sa-linux-verify-'));
  const realTempDir = fs.realpathSync(tempDir);
  const fileToken = crypto.randomBytes(6).toString('hex');
  const markerToken = crypto.randomBytes(10).toString('hex');
  const sampleFilename = `verify-${fileToken}.txt`;
  const bodyMarker = `MCP_VERIFY_MARKER_${markerToken}`;
  const sampleFilePath = path.join(tempDir, sampleFilename);

  fs.writeFileSync(
    sampleFilePath,
    [
      'MCP SuperAssistant G local SSE verification sample',
      `Filename: ${sampleFilename}`,
      `BodyMarker: ${bodyMarker}`,
    ].join('\n') + '\n',
    'utf8',
  );

  const stats = {
    handshakes: 0,
    toolListRequests: 0,
    toolCounts: {
      [SEARCH_TOOL_NAME]: 0,
      [READ_TOOL_NAME]: 0,
    },
    totalBusinessToolCalls: 0,
    toolCalls: [],
    events: [],
  };

  const recordEvent = (kind, detail = {}) => {
    const entry = {
      seq: stats.events.length + 1,
      timestamp: new Date().toISOString(),
      kind,
      ...detail,
    };
    stats.events.push(entry);
    if (logFile) {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.appendFileSync(logFile, JSON.stringify(entry) + '\n', 'utf8');
    }
    if (!quiet) {
      console.log(`[mcp-sse-server] ${JSON.stringify(entry)}`);
    }
  };

  const createMcpServerInstance = () => {
    const server = new Server(
      { name: 'mcp-superassistant-g-verify-server', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return { tools: TOOL_DEFINITIONS };
    });

    server.setRequestHandler(CallToolRequestSchema, async request => {
      const toolName = request.params?.name;
      const args = request.params?.arguments ?? {};
      const callRecord = {
        seq: stats.toolCalls.length + 1,
        timestamp: new Date().toISOString(),
        tool: toolName,
        args,
        ok: false,
      };

      try {
        if (toolName === SEARCH_TOOL_NAME) {
          if (args && typeof args !== 'object') {
            throw new McpError(ErrorCode.InvalidParams, 'arguments must be an object');
          }
          const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
          const entries = fs
            .readdirSync(tempDir, { withFileTypes: true })
            .filter(ent => ent.isFile())
            .map(ent => ent.name)
            .filter(name => !query || name.toLowerCase().includes(query))
            .sort();

          stats.toolCounts[SEARCH_TOOL_NAME] = (stats.toolCounts[SEARCH_TOOL_NAME] || 0) + 1;
          stats.totalBusinessToolCalls += 1;
          callRecord.ok = true;
          stats.toolCalls.push(callRecord);
          recordEvent('tool_call', { tool: toolName, args, ok: true, count: stats.toolCounts[SEARCH_TOOL_NAME] });

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ files: entries, count: entries.length }),
              },
            ],
          };
        }

        if (toolName === READ_TOOL_NAME) {
          const filename = args?.filename;
          if (!isSafeFlatFilename(filename)) {
            throw new McpError(ErrorCode.InvalidParams, 'filename must be a plain filename from search_test_files');
          }
          const targetPath = path.join(tempDir, filename);
          if (!fs.existsSync(targetPath)) {
            throw new McpError(ErrorCode.InvalidParams, `File not found: ${filename}`);
          }
          const realTarget = fs.realpathSync(targetPath);
          if (path.dirname(realTarget) !== realTempDir) {
            throw new McpError(ErrorCode.InvalidParams, 'Access denied outside temporary test directory');
          }
          const content = fs.readFileSync(realTarget, 'utf8');

          stats.toolCounts[READ_TOOL_NAME] = (stats.toolCounts[READ_TOOL_NAME] || 0) + 1;
          stats.totalBusinessToolCalls += 1;
          callRecord.ok = true;
          stats.toolCalls.push(callRecord);
          recordEvent('tool_call', { tool: toolName, args, ok: true, count: stats.toolCounts[READ_TOOL_NAME] });

          return {
            content: [
              {
                type: 'text',
                text: content,
              },
            ],
          };
        }

        throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        callRecord.error = errMsg;
        stats.toolCalls.push(callRecord);
        recordEvent('tool_call_error', { tool: toolName, args, error: errMsg });
        throw err;
      }
    });

    return server;
  };

  const sessions = new Map();

  const getStats = () => ({
    uri,
    port: actualPort,
    sampleFilename,
    handshakes: stats.handshakes,
    toolListRequests: stats.toolListRequests,
    toolCounts: { ...stats.toolCounts },
    totalBusinessToolCalls: stats.totalBusinessToolCalls,
    toolCalls: stats.toolCalls.map(c => ({ ...c, args: c.args ? { ...c.args } : {} })),
    events: stats.events.map(e => ({ ...e })),
  });

  let actualPort = 0;
  let uri = '';

  const httpServer = http.createServer(async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${actualPort || requestedPort || 80}`);

    if (req.method === 'GET' && reqUrl.pathname === '/sse') {
      const transport = new SSEServerTransport('/message', res);
      const mcpServer = createMcpServerInstance();
      sessions.set(transport.sessionId, { server: mcpServer, transport });
      recordEvent('sse_connected', { sessionId: transport.sessionId });

      transport.onclose = () => {
        sessions.delete(transport.sessionId);
        recordEvent('sse_closed', { sessionId: transport.sessionId });
      };
      transport.onerror = err => {
        recordEvent('sse_error', {
          sessionId: transport.sessionId,
          error: err instanceof Error ? err.message : String(err),
        });
      };

      try {
        await mcpServer.connect(transport);
      } catch (err) {
        sessions.delete(transport.sessionId);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(err instanceof Error ? err.message : String(err));
        }
      }
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/message') {
      const sessionId = reqUrl.searchParams.get('sessionId');
      const session = sessionId ? sessions.get(sessionId) : null;
      if (!session) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Unknown or closed SSE session' }));
        return;
      }
      try {
        const parsedBody = await readJsonBody(req);
        if (parsedBody && typeof parsedBody === 'object') {
          if (parsedBody.method === 'initialize') {
            stats.handshakes += 1;
            recordEvent('handshake', { sessionId, count: stats.handshakes });
          } else if (parsedBody.method === 'tools/list') {
            stats.toolListRequests += 1;
            recordEvent('tools_list', { sessionId, count: stats.toolListRequests });
          }
        }
        await session.transport.handlePostMessage(req, res, parsedBody);
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      }
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/__stats') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(getStats(), null, 2));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, '127.0.0.1', () => {
      httpServer.off('error', reject);
      const addr = httpServer.address();
      actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
      uri = `http://127.0.0.1:${actualPort}/sse`;
      resolve();
    });
  });

  recordEvent('server_started', { uri, port: actualPort, sampleFilename });

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const { server, transport } of sessions.values()) {
      try {
        await transport.close();
      } catch {}
      try {
        await server.close();
      } catch {}
    }
    sessions.clear();
    await new Promise(resolve => {
      httpServer.close(() => resolve());
      httpServer.closeAllConnections?.();
    });
    recordEvent('server_stopped', {
      handshakes: stats.handshakes,
      toolListRequests: stats.toolListRequests,
      toolCounts: { ...stats.toolCounts },
    });
    if (!keepTemp) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  };

  return {
    uri,
    port: actualPort,
    tempDir,
    sampleFilename,
    bodyMarker,
    sampleFilePath,
    statsUrl: `http://127.0.0.1:${actualPort}/__stats`,
    getStats,
    close,
  };
}

function parseCliArgs(argv) {
  const out = { port: Number(process.env.MCP_TEST_PORT || 0), logFile: process.env.MCP_TEST_LOG_FILE || '', keepTemp: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') out.help = true;
    else if (arg === '--keep-temp') out.keepTemp = true;
    else if (arg === '--port' && i + 1 < argv.length) out.port = Number(argv[++i]);
    else if (arg.startsWith('--port=')) out.port = Number(arg.slice('--port='.length));
    else if (arg === '--log-file' && i + 1 < argv.length) out.logFile = argv[++i];
    else if (arg.startsWith('--log-file=')) out.logFile = arg.slice('--log-file='.length);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`Usage: node scripts/linux-extension-test/mcp-sse-server.mjs [--port <port>] [--log-file <path>] [--keep-temp]

Starts a loopback-only local SSE MCP verification server with a randomized sample file and two read-only tools (${SEARCH_TOOL_NAME}, ${READ_TOOL_NAME}).`);
    process.exit(0);
  }

  const instance = await startTestMcpServer({
    port: opts.port,
    logFile: opts.logFile || undefined,
    keepTemp: opts.keepTemp,
  });

  console.log('');
  console.log('=== Local SSE MCP Verification Server Ready ===');
  console.log(`SSE URI         : ${instance.uri}`);
  console.log(`Stats URL       : ${instance.statsUrl}`);
  console.log(`Temp Dir        : ${instance.tempDir}`);
  console.log(`Sample Filename : ${instance.sampleFilename}`);
  console.log(`Expected Marker : ${instance.bodyMarker}  (keep out of AI prompts)`);
  console.log('Tools           : search_test_files (filenames only), read_test_file (returns body + marker)');
  console.log('Press Ctrl+C to stop and print final execution counts.');
  console.log('');

  const shutdown = async signal => {
    console.log(`\nReceived ${signal}, shutting down...`);
    const summary = instance.getStats();
    await instance.close();
    console.log('=== Final Execution Summary ===');
    console.log(JSON.stringify({
      handshakes: summary.handshakes,
      toolListRequests: summary.toolListRequests,
      toolCounts: summary.toolCounts,
      totalBusinessToolCalls: summary.totalBusinessToolCalls,
      toolCalls: summary.toolCalls,
    }, null, 2));
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
