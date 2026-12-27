#!/usr/bin/env node
// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { READ_TOOL_NAME, SEARCH_TOOL_NAME, startTestMcpServer } from './mcp-sse-server.mjs';

class StageError extends Error {
  constructor(stage, message) {
    super(`[stage: ${stage}] ${message}`);
    this.name = 'StageError';
    this.stage = stage;
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function parseArgs(argv) {
  const opts = {
    zip: process.env.EXTENSION_ZIP || '',
    dir: process.env.EXTENSION_DIR || '',
    chrome: process.env.CHROME_PATH || '',
    timeoutMs: Number(process.env.LINUX_EXT_TEST_TIMEOUT_MS || 60000),
    headless: process.env.LINUX_EXT_TEST_HEADLESS !== 'false',
    keepTemp: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--keep-temp') opts.keepTemp = true;
    else if (arg === '--headed') opts.headless = false;
    else if (arg === '--headless') opts.headless = true;
    else if (arg.startsWith('--headless=')) opts.headless = arg.slice('--headless='.length) !== 'false';
    else if (arg === '--zip' && i + 1 < argv.length) opts.zip = argv[++i];
    else if (arg.startsWith('--zip=')) opts.zip = arg.slice('--zip='.length);
    else if (arg === '--dir' && i + 1 < argv.length) opts.dir = argv[++i];
    else if (arg.startsWith('--dir=')) opts.dir = arg.slice('--dir='.length);
    else if (arg === '--chrome' && i + 1 < argv.length) opts.chrome = argv[++i];
    else if (arg.startsWith('--chrome=')) opts.chrome = arg.slice('--chrome='.length);
    else if (arg === '--timeout-ms' && i + 1 < argv.length) opts.timeoutMs = Number(argv[++i]);
    else if (arg.startsWith('--timeout-ms=')) opts.timeoutMs = Number(arg.slice('--timeout-ms='.length));
    else throw new StageError('validate-inputs', `Unknown argument: ${arg}`);
  }
  return opts;
}

function printHelp() {
  console.log(`Usage: pnpm test:linux-extension -- --zip <path-to-extension.zip> [--chrome <path-to-chrome>]

Options / Env:
  --zip <path>          Path to packaged Chrome extension .zip (env: EXTENSION_ZIP)
  --dir <path>          Optional unpacked extension directory instead of --zip (env: EXTENSION_DIR)
  --chrome <path>       Path to Chrome for Testing / Chromium binary (env: CHROME_PATH)
  --timeout-ms <ms>     Overall step timeout in milliseconds (default: 60000)
  --headed              Launch browser with visible window instead of --headless=new
  --keep-temp           Keep extracted extension dir and browser profile for debugging
  -h, --help            Show this help`);
}

function resolveChromeBinary(explicitPath) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new StageError('validate-browser', `Configured Chrome binary does not exist: ${explicitPath}`);
    }
    return path.resolve(explicitPath);
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')
      : null,
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new StageError(
    'validate-browser',
    'Chrome/Chromium binary not found. Pass --chrome <path> or set CHROME_PATH (Chrome for Testing recommended).',
  );
}

function getChromeVersion(chromePath) {
  try {
    return execFileSync(chromePath, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (err) {
    return `unknown (${err instanceof Error ? err.message : String(err)})`;
  }
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

export function extractZipToEmptyDir(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new StageError('extract-zip', `Not a valid ZIP archive (EOCD header missing): ${zipPath}`);
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buf.readUInt32LE(eocdOffset + 16);
  if (centralDirOffset + centralDirSize > buf.length) {
    throw new StageError('extract-zip', `Corrupt ZIP central directory bounds: ${zipPath}`);
  }

  const resolvedDest = path.resolve(destDir);
  let offset = centralDirOffset;
  let extractedFiles = 0;

  for (let idx = 0; idx < totalEntries; idx++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) {
      throw new StageError('extract-zip', `Invalid ZIP central directory entry at index ${idx}`);
    }
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);
    const rawName = buf.subarray(offset + 46, offset + 46 + fileNameLen).toString('utf8');
    offset += 46 + fileNameLen + extraLen + commentLen;

    const normalizedName = rawName.replace(/\\/g, '/');
    if (!normalizedName || normalizedName.startsWith('/') || normalizedName.includes('..')) {
      throw new StageError('extract-zip', `Unsafe ZIP entry path: ${rawName}`);
    }
    const targetPath = path.resolve(resolvedDest, normalizedName);
    if (targetPath !== resolvedDest && !targetPath.startsWith(resolvedDest + path.sep)) {
      throw new StageError('extract-zip', `ZIP path traversal blocked: ${rawName}`);
    }

    if (normalizedName.endsWith('/')) {
      fs.mkdirSync(targetPath, { recursive: true });
      continue;
    }

    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new StageError('extract-zip', `Invalid ZIP local file header for ${rawName}`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);

    let content;
    if (compressionMethod === 0) {
      content = compressed;
    } else if (compressionMethod === 8) {
      content = zlib.inflateRawSync(compressed);
    } else {
      throw new StageError('extract-zip', `Unsupported ZIP compression method ${compressionMethod} for ${rawName}`);
    }
    if (content.length !== uncompressedSize) {
      throw new StageError(
        'extract-zip',
        `Size mismatch extracting ${rawName}: expected ${uncompressedSize}, got ${content.length}`,
      );
    }

    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content);
    extractedFiles += 1;
  }

  return extractedFiles;
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`));
        } else {
          entry.resolve(msg.result ?? {});
        }
      }
    });
    ws.addEventListener('close', () => {
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`CDP WebSocket closed while waiting for ${entry.method}`));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      });
      ws.addEventListener('error', err => {
        clearTimeout(timer);
        reject(new Error(`CDP WebSocket error: ${err?.message || String(err)}`));
      });
    });
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      this.ws.send(JSON.stringify(payload));
    });
  }

  async evalInSession(sessionId, expression, timeoutMs = 30000) {
    const res = await this.send(
      'Runtime.evaluate',
      {
        expression,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const detail =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Page evaluation exception: ${detail}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function waitForCdpEndpoint(debugPort, chromeProc, getStderrTail, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (chromeProc.exitCode !== null) {
      throw new StageError(
        'launch-chrome',
        `Chrome exited prematurely with code ${chromeProc.exitCode}. Stderr:\n${getStderrTail()}`,
      );
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (resp.ok) {
        const data = await resp.json();
        if (data.webSocketDebuggerUrl) return data;
      }
    } catch {}
    await sleep(150);
  }
  throw new StageError(
    'launch-chrome',
    `Timed out waiting for Chrome DevTools endpoint on 127.0.0.1:${debugPort}. Stderr:\n${getStderrTail()}`,
  );
}

function findExtensionIdFromPreferences(userDataDir, extensionDir) {
  const prefsPath = path.join(userDataDir, 'Default', 'Preferences');
  if (!fs.existsSync(prefsPath)) return null;
  try {
    const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    const settings = prefs?.extensions?.settings;
    if (!settings || typeof settings !== 'object') return null;
    const normalizedTarget = path.resolve(extensionDir).toLowerCase();
    for (const [id, info] of Object.entries(settings)) {
      const p = info?.path;
      if (typeof p === 'string' && path.resolve(p).toLowerCase() === normalizedTarget) {
        return id;
      }
    }
  } catch {}
  return null;
}

// Chromium derives an unpacked extension's ID from its public key, or from
// the native bytes of its absolute path (UTF-16LE on Windows).
export function extensionIdForPath(extensionDir, manifestKey, platform = process.platform) {
  const absolutePath = platform === 'win32'
    ? path.win32.resolve(extensionDir).replace(/^[a-z]:/, drive => drive.toUpperCase())
    : path.posix.resolve(extensionDir);
  const identity = manifestKey
    ? Buffer.from(manifestKey, 'base64')
    : Buffer.from(absolutePath, platform === 'win32' ? 'utf16le' : 'utf8');
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 32)
    .replace(/[0-9a-f]/g, digit => String.fromCharCode(97 + parseInt(digit, 16)));
}

export async function waitForLoadedExtension(cdp, userDataDir, extensionDir, getStderrTail, timeoutMs) {
  const manifest = JSON.parse(fs.readFileSync(path.join(extensionDir, 'manifest.json'), 'utf8'));
  const expectedId = extensionIdForPath(extensionDir, manifest.key);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { targetInfos = [] } = await cdp.send('Target.getTargets');
    for (const info of targetInfos) {
      const match = typeof info.url === 'string' && info.url.match(/^chrome-extension:\/\/([a-p]{32})\/background\.js$/);
      if (info.type === 'service_worker' && match?.[1] === expectedId) {
        return { extId: match[1], source: `service_worker (${info.type})` };
      }
    }
    const prefId = findExtensionIdFromPreferences(userDataDir, extensionDir);
    if (prefId === expectedId) {
      return { extId: prefId, source: 'Default/Preferences' };
    }
    await sleep(200);
  }
  throw new StageError(
    'verify-extension-loaded',
    `Extension ${expectedId} did not load from ${extensionDir} within ${timeoutMs}ms (note: Chrome 137+ branded builds ignore --load-extension; use Chrome for Testing). Stderr:\n${getStderrTail()}`,
  );
}

function extractTextFromToolResult(result) {
  if (!result) return '';
  if (typeof result === 'string') return result;
  if (Array.isArray(result.content)) {
    return result.content
      .map(item => (typeof item?.text === 'string' ? item.text : JSON.stringify(item)))
      .join('\n');
  }
  return JSON.stringify(result);
}

export async function runLinuxExtensionVerification(options) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 60000;
  const chromePath = resolveChromeBinary(options.chrome);
  const chromeVersion = getChromeVersion(chromePath);
  console.log(`[stage: validate-browser] Chrome binary : ${chromePath}`);
  console.log(`[stage: validate-browser] Chrome version: ${chromeVersion}`);

  if (!options.zip && !options.dir) {
    throw new StageError(
      'validate-inputs',
      'Missing extension artifact. Pass --zip <path> (or EXTENSION_ZIP) or --dir <unpacked-dir> (or EXTENSION_DIR).',
    );
  }

  let extractedTempDir = null;
  let extensionDir = '';
  let zipSha256 = null;

  if (options.zip) {
    const resolvedZip = path.resolve(options.zip);
    if (!fs.existsSync(resolvedZip)) {
      throw new StageError('extract-zip', `ZIP archive not found: ${resolvedZip}`);
    }
    zipSha256 = sha256File(resolvedZip);
    extractedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sa-zip-extract-'));
    const count = extractZipToEmptyDir(resolvedZip, extractedTempDir);
    extensionDir = extractedTempDir;
    console.log(`[stage: extract-zip] ZIP path      : ${resolvedZip}`);
    console.log(`[stage: extract-zip] ZIP SHA-256   : ${zipSha256}`);
    console.log(`[stage: extract-zip] Extracted     : ${count} files -> ${extensionDir}`);
  } else {
    extensionDir = path.resolve(options.dir);
    if (!fs.existsSync(extensionDir)) {
      throw new StageError('extract-zip', `Extension directory not found: ${extensionDir}`);
    }
    console.log(`[stage: extract-zip] Unpacked dir  : ${extensionDir}`);
  }

  const manifestPath = path.join(extensionDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new StageError('extract-zip', `manifest.json not found at extension root: ${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.manifest_version !== 3) {
    throw new StageError('extract-zip', `Expected MV3 manifest, got manifest_version=${manifest.manifest_version}`);
  }
  console.log(
    `[stage: extract-zip] Manifest      : ${manifest.name} v${manifest.version} (${manifest.version_name || 'no version_name'})`,
  );

  const server = await startTestMcpServer({ port: 0, quiet: false });
  console.log(`[stage: start-mcp-server] SSE URI         : ${server.uri}`);
  console.log(`[stage: start-mcp-server] Sample filename : ${server.sampleFilename}`);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-sa-chrome-profile-'));
  const debugPort = await getFreeLoopbackPort();
  const stderrLines = [];
  const getStderrTail = () => stderrLines.slice(-40).join('\n') || '(no stderr)';

  let chromeProc = null;
  let cdp = null;

  try {
    const chromeArgs = [
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${debugPort}`,
      '--remote-debugging-address=127.0.0.1',
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-background-networking',
      ...(options.headless ? ['--headless=new'] : []),
      ...(process.platform === 'linux' &&
      (process.env.CI === 'true' || process.env.CHROME_NO_SANDBOX === '1' || process.getuid?.() === 0)
        ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
        : []),
      'about:blank',
    ];

    chromeProc = spawn(chromePath, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    chromeProc.stderr.on('data', chunk => {
      const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      stderrLines.push(...lines);
      if (stderrLines.length > 200) stderrLines.splice(0, stderrLines.length - 200);
    });

    const versionInfo = await waitForCdpEndpoint(debugPort, chromeProc, getStderrTail, Math.min(timeoutMs, 30000));
    cdp = await CdpClient.connect(versionInfo.webSocketDebuggerUrl, Math.min(timeoutMs, 15000));
    console.log(`[stage: launch-chrome] Connected CDP : ${versionInfo.Browser || chromeVersion}`);

    const { extId, source: extSource } = await waitForLoadedExtension(
      cdp,
      userDataDir,
      extensionDir,
      getStderrTail,
      Math.min(timeoutMs, 20000),
    );
    console.log(`[stage: verify-extension-loaded] Extension ID : ${extId} (via ${extSource})`);

    const optionsUrl = `chrome-extension://${extId}/options/index.html`;
    const { targetId } = await cdp.send('Target.createTarget', { url: optionsUrl });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Page.enable', {}, sessionId);

    const waitOptionsReadyScript = `(
      async () => {
        const deadline = Date.now() + ${Math.min(timeoutMs, 20000)};
        while (Date.now() < deadline) {
          const input = document.querySelector('input[placeholder="http://localhost:3006/sse"]');
          if (input && input.value && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
            return {
              href: location.href,
              name: chrome.runtime.getManifest()?.name || '',
              version: chrome.runtime.getManifest()?.version || '',
            };
          }
          await new Promise(r => setTimeout(r, 100));
        }
        throw new Error('Options page MCP Server URL input did not render in time (body=' + document.body.innerText.slice(0, 200) + ')');
      }
    )()`;

    let pageInfo;
    try {
      pageInfo = await cdp.evalInSession(sessionId, waitOptionsReadyScript, Math.min(timeoutMs, 25000));
    } catch (err) {
      throw new StageError('configure-options-page', err instanceof Error ? err.message : String(err));
    }
    console.log(
      `[stage: configure-options-page] Options ready : ${pageInfo.href} (${pageInfo.name} v${pageInfo.version})`,
    );

    const configureAndConnectScript = `(
      async () => {
        const sseUri = ${JSON.stringify(server.uri)};
        const input = document.querySelector('input[placeholder="http://localhost:3006/sse"]');
        if (!input) throw new Error('MCP Server URL input missing');

        let card = input.closest('section');
        if (!card) {
          let cur = input.parentElement;
          while (cur && !cur.querySelector('select')) cur = cur.parentElement;
          card = cur;
        }
        if (!card) throw new Error('MCP Server card container not found');

        const select = card.querySelector('select');
        if (!select) throw new Error('Transport select control not found in MCP server card');
        const saveBtn =
          card.querySelector('button[data-testid="mcp-save-reconnect"]') ||
          Array.from(card.querySelectorAll('button[type="button"]')).find(btn =>
            /save\s*&\s*reconnect|保存并重连/i.test(btn.textContent || ''),
          ) ||
          card.querySelector('button[type="button"]');
        if (!saveBtn) throw new Error('Save button not found in MCP server card');

        const selectSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
        selectSetter.call(select, 'sse');
        select.dispatchEvent(new Event('change', { bubbles: true }));

        const inputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
        inputSetter.call(input, sseUri);
        input.dispatchEvent(new Event('input', { bubbles: true }));

        await new Promise(r => setTimeout(r, 50));
        saveBtn.click();

        const sendMcp = async (type, payload = {}) => {
          const msg = { type, payload, origin: 'options', timestamp: Date.now(), id: 'linux-ext-test-' + Math.random().toString(36).slice(2) };
          const res = await chrome.runtime.sendMessage(msg);
          return res;
        };

        const deadline = Date.now() + ${Math.min(timeoutMs, 25000)};
        let lastStatus = null;
        let uiConnected = false;
        while (Date.now() < deadline) {
          const statusRes = await sendMcp('mcp:get-connection-status');
          lastStatus = statusRes;
          const greenDot = card.querySelector('.bg-green-500');
          if (statusRes?.success && statusRes?.payload?.isConnected === true && greenDot) {
            uiConnected = true;
            break;
          }
          await new Promise(r => setTimeout(r, 300));
        }

        const errorText = Array.from(card.querySelectorAll('span')).map(s => s.textContent?.trim()).filter(Boolean);
        if (!uiConnected) {
          throw new Error(
            'Extension did not report connected in Options UI. lastStatus=' +
              JSON.stringify(lastStatus) +
              ' cardSpans=' +
              JSON.stringify(errorText),
          );
        }
        return { connected: true, status: lastStatus.payload };
      }
    )()`;

    let connectResult;
    try {
      connectResult = await cdp.evalInSession(sessionId, configureAndConnectScript, Math.min(timeoutMs, 30000));
    } catch (err) {
      throw new StageError('configure-options-page', err instanceof Error ? err.message : String(err));
    }
    console.log(`[stage: configure-options-page] Connected    : ${JSON.stringify(connectResult.status)}`);

    const listAndCallScript = `(
      async () => {
        const sendMcp = async (type, payload = {}) => {
          const msg = { type, payload, origin: 'options', timestamp: Date.now(), id: 'linux-ext-test-' + Math.random().toString(36).slice(2) };
          const res = await chrome.runtime.sendMessage(msg);
          if (!res?.success) {
            throw new Error(type + ' failed: ' + (res?.error || JSON.stringify(res)));
          }
          return res.payload;
        };

        const tools = await sendMcp('mcp:get-tools', { forceRefresh: true });
        if (!Array.isArray(tools)) {
          throw new Error('mcp:get-tools did not return an array: ' + JSON.stringify(tools));
        }
        const toolNames = tools.map(t => t?.name).filter(Boolean);

        const searchRes = await sendMcp('mcp:call-tool', {
          toolName: ${JSON.stringify(SEARCH_TOOL_NAME)},
          args: {},
        });
        const searchText = Array.isArray(searchRes?.content)
          ? searchRes.content.map(c => c?.text || '').join('\\n')
          : JSON.stringify(searchRes);
        let parsedSearch;
        try {
          parsedSearch = JSON.parse(searchText);
        } catch (err) {
          throw new Error('search_test_files did not return JSON: ' + searchText);
        }
        const foundFilename = Array.isArray(parsedSearch?.files) ? parsedSearch.files[0] : null;
        if (!foundFilename) {
          throw new Error('search_test_files returned no filename: ' + searchText);
        }

        const readRes = await sendMcp('mcp:call-tool', {
          toolName: ${JSON.stringify(READ_TOOL_NAME)},
          args: { filename: foundFilename },
        });
        return { toolNames, searchText, foundFilename, readRes };
      }
    )()`;

    let toolFlow;
    try {
      toolFlow = await cdp.evalInSession(sessionId, listAndCallScript, Math.min(timeoutMs, 30000));
    } catch (err) {
      throw new StageError('list-and-call-tools', err instanceof Error ? err.message : String(err));
    }

    if (!toolFlow.toolNames.includes(SEARCH_TOOL_NAME) || !toolFlow.toolNames.includes(READ_TOOL_NAME)) {
      throw new StageError(
        'list-and-call-tools',
        `Expected tools [${SEARCH_TOOL_NAME}, ${READ_TOOL_NAME}] not found in mcp:get-tools result: ${JSON.stringify(toolFlow.toolNames)}`,
      );
    }
    if (toolFlow.foundFilename !== server.sampleFilename) {
      throw new StageError(
        'list-and-call-tools',
        `search_test_files filename mismatch: expected ${server.sampleFilename}, got ${toolFlow.foundFilename}`,
      );
    }
    if (toolFlow.searchText.includes(server.bodyMarker)) {
      throw new StageError(
        'list-and-call-tools',
        'search_test_files unexpectedly leaked bodyMarker; body marker must only come from read_test_file.',
      );
    }
    const readText = extractTextFromToolResult(toolFlow.readRes);
    if (!readText.includes(server.bodyMarker)) {
      throw new StageError(
        'list-and-call-tools',
        `read_test_file response missing expected bodyMarker (${server.bodyMarker}). Got: ${readText}`,
      );
    }
    console.log(`[stage: list-and-call-tools] Tools listed  : ${JSON.stringify(toolFlow.toolNames)}`);
    console.log(`[stage: list-and-call-tools] Search found  : ${toolFlow.foundFilename}`);
    console.log(`[stage: list-and-call-tools] Read verified : body marker matched (${server.bodyMarker.length} chars)`);

    const stats = server.getStats();
    if (stats.handshakes < 1) {
      throw new StageError('verify-server-audit', `Expected >=1 handshake, got ${stats.handshakes}`);
    }
    if (stats.toolListRequests < 1) {
      throw new StageError('verify-server-audit', `Expected >=1 tools/list request, got ${stats.toolListRequests}`);
    }
    if (stats.toolCounts[SEARCH_TOOL_NAME] !== 1) {
      throw new StageError(
        'verify-server-audit',
        `Expected ${SEARCH_TOOL_NAME} count === 1, got ${stats.toolCounts[SEARCH_TOOL_NAME]}`,
      );
    }
    if (stats.toolCounts[READ_TOOL_NAME] !== 1) {
      throw new StageError(
        'verify-server-audit',
        `Expected ${READ_TOOL_NAME} count === 1, got ${stats.toolCounts[READ_TOOL_NAME]}`,
      );
    }
    const readCall = stats.toolCalls.find(c => c.tool === READ_TOOL_NAME && c.ok);
    if (!readCall || readCall.args?.filename !== server.sampleFilename) {
      throw new StageError(
        'verify-server-audit',
        `Server read_test_file call record mismatch: ${JSON.stringify(readCall)}`,
      );
    }

    console.log(
      `[stage: verify-server-audit] Audit passed : handshakes=${stats.handshakes}, tools/list=${stats.toolListRequests}, ${SEARCH_TOOL_NAME}=${stats.toolCounts[SEARCH_TOOL_NAME]}, ${READ_TOOL_NAME}=${stats.toolCounts[READ_TOOL_NAME]}`,
    );
    console.log('');
    console.log('PASS: Packaged extension verified through real MV3 background + local SSE MCP server.');

    return {
      chromePath,
      chromeVersion,
      zipSha256,
      extId,
      manifestVersion: manifest.version,
      manifestVersionName: manifest.version_name,
      stats,
    };
  } finally {
    cdp?.close();
    if (chromeProc && chromeProc.exitCode === null) {
      try {
        chromeProc.kill('SIGTERM');
      } catch {}
      await sleep(300);
      if (chromeProc.exitCode === null) {
        try {
          chromeProc.kill('SIGKILL');
        } catch {}
      }
    }
    await server.close();
    if (!options.keepTemp) {
      for (const dir of [userDataDir, extractedTempDir].filter(Boolean)) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    await runLinuxExtensionVerification(opts);
    process.exit(0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}
