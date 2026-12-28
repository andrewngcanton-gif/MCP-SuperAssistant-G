// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '../..');
const require = createRequire(path.join(repoRoot, 'package.json'));
const esbuild = require('esbuild');

async function stopChromeTree(proc) {
  if (!proc?.pid) return;
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  if (exited()) return;
  const waitForExit = async timeoutMs => {
    if (exited()) return;
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        proc.off('exit', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      proc.once('exit', done);
    });
  };
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      proc.kill('SIGTERM');
    }
  }
  await waitForExit(5000);
  if (!exited()) {
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        proc.kill('SIGKILL');
      }
    }
    await waitForExit(5000);
  }
  if (!exited()) throw new Error(`Chrome process tree ${proc.pid} did not exit`);
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe')
      : null,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    'Chrome/Chromium binary not found. Set CHROME_PATH to your Chrome executable to run DOM tests.',
  );
}

async function startHybridBridge() {
  const child = spawn(process.execPath, [path.join(testDir, '../hybrid-tools/bridge-server.mjs')], {
    cwd: repoRoot,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', chunk => {
    stderr += chunk.toString('utf8');
    if (stderr.length > 4000) stderr = stderr.slice(-4000);
  });

  let ready;
  let bridgeTempDir;
  try {
    ready = await new Promise((resolve, reject) => {
      let buffer = '';
      const timeout = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`Timed out waiting for hybrid MCP bridge\n${stderr}`));
      }, 30000);
      const settle = (fn, value) => {
        clearTimeout(timeout);
        child.stdout?.removeAllListeners('data');
        child.removeAllListeners('exit');
        fn(value);
      };
      child.stdout?.on('data', chunk => {
        buffer += chunk.toString('utf8');
        for (const line of buffer.split(/\r?\n/)) {
          if (!line.startsWith('MCP_BRIDGE_READY ')) continue;
          try {
            settle(resolve, JSON.parse(line.slice('MCP_BRIDGE_READY '.length)));
          } catch (err) {
            settle(reject, new Error(`Invalid hybrid bridge handshake: ${line}`));
          }
          return;
        }
        if (buffer.length > 8000) buffer = buffer.slice(-4000);
      });
      child.once('exit', (code, signal) => {
        settle(reject, new Error(`Hybrid MCP bridge exited before ready (code=${code}, signal=${signal})\n${stderr}`));
      });
      child.once('error', err => settle(reject, err));
    });
    // The child reports its mkdtemp directory; constrain cleanup to that fixture
    // prefix directly under the OS temp directory before any recursive removal.
    const tempRoot = fs.realpathSync(os.tmpdir());
    if (!path.isAbsolute(ready.tempDir)) throw new Error('Hybrid bridge reported a relative temp directory');
    bridgeTempDir = fs.realpathSync(ready.tempDir);
    if (path.dirname(bridgeTempDir) !== tempRoot || !/^mcp-sa-linux-verify-[a-z0-9]+$/i.test(path.basename(bridgeTempDir))) {
      throw new Error(`Unexpected hybrid bridge temp directory: ${bridgeTempDir}`);
    }
  } catch (err) {
    child.kill('SIGTERM');
    throw err;
  }

  return {
    env: { bridgeUrl: ready.bridgeUrl },
    stop: async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await Promise.race([
          new Promise(resolve => child.once('exit', resolve)),
          new Promise(resolve => setTimeout(resolve, 5000)),
        ]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      if (bridgeTempDir) {
        try {
          fs.rmSync(bridgeTempDir, { recursive: true, force: true });
        } catch (err) {
          console.warn(`Could not remove hybrid fixture ${bridgeTempDir}: ${err.message}`);
        }
      }
    },
  };
}

const SUITE_LIFECYCLES = {
  'hybrid-closed-loop.test.ts': startHybridBridge,
};

const locationShim = `
const __origAdd = EventTarget.prototype.addEventListener;
const __origRem = EventTarget.prototype.removeEventListener;
const __wrapped = new WeakMap();
EventTarget.prototype.addEventListener = function(type, fn, opts) {
  if (typeof fn !== 'function') return __origAdd.call(this, type, fn, opts);
  let w = __wrapped.get(fn);
  if (!w) {
    w = function(ev) {
      if (ev && ev.__simTrusted) {
        const proxy = new Proxy(ev, {
          get(t, p) {
            if (p === 'isTrusted') return true;
            const v = Reflect.get(t, p, t);
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
        return fn.call(this, proxy);
      }
      return fn.call(this, ev);
    };
    __wrapped.set(fn, w);
  }
  return __origAdd.call(this, type, w, opts);
};
EventTarget.prototype.removeEventListener = function(type, fn, opts) {
  const w = (typeof fn === 'function' && __wrapped.get(fn)) || fn;
  return __origRem.call(this, type, w, opts);
};
const __onclickDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick');
if (__onclickDesc && __onclickDesc.set) {
  Object.defineProperty(HTMLElement.prototype, 'onclick', {
    configurable: true,
    enumerable: true,
    get() {
      return __onclickDesc.get ? __onclickDesc.get.call(this) : null;
    },
    set(fn) {
      if (typeof fn !== 'function') return __onclickDesc.set.call(this, fn);
      let w = __wrapped.get(fn);
      if (!w) {
        w = function(ev) {
          if (ev && ev.__simTrusted) {
            const proxy = new Proxy(ev, {
              get(t, p) {
                if (p === 'isTrusted') return true;
                const v = Reflect.get(t, p, t);
                return typeof v === 'function' ? v.bind(t) : v;
              },
            });
            return fn.call(this, proxy);
          }
          return fn.call(this, ev);
        };
        __wrapped.set(fn, w);
      }
      return __onclickDesc.set.call(this, w);
    },
  });
}
const __mockState = { host: 'aistudio.google.com', pathname: '/prompts/new_chat', search: '', hash: '' };
const __applyMockUrl = (raw, base) => {
  try {
    const u = new URL(String(raw ?? '/'), base);
    __mockState.pathname = u.pathname;
    __mockState.search = u.search;
    __mockState.hash = u.hash;
  } catch {
    __mockState.pathname = String(raw ?? '/');
    __mockState.search = '';
    __mockState.hash = '';
  }
};
window.__setMockHost = (h) => { __mockState.host = h; };
window.__setMockPath = (p) => { __applyMockUrl(p, 'https://' + __mockState.host); };
for (const __m of ['pushState', 'replaceState']) {
  const __origHist = history[__m].bind(history);
  history[__m] = function(state, unused, url) {
    const res = __origHist(state, unused, url);
    if (url != null) {
      __applyMockUrl(url, location.href);
    }
    return res;
  };
}
const location = {
  get hostname() { return __mockState.host; },
  get host() { return __mockState.host; },
  get origin() { return 'https://' + __mockState.host; },
  get protocol() { return 'https:'; },
  get pathname() { return __mockState.pathname; },
  get search() { return __mockState.search; },
  get hash() { return __mockState.hash; },
  get href() { return 'https://' + __mockState.host + __mockState.pathname + __mockState.search + __mockState.hash; },
};
window.chrome = window.chrome || {};
window.chrome.runtime = window.chrome.runtime || { getURL: () => '', sendMessage: async () => ({}) };
window.chrome.runtime.id = window.chrome.runtime.id || 'test-extension';
window.chrome.runtime.getManifest = window.chrome.runtime.getManifest || (() => ({}));
window.chrome.runtime.onMessage = window.chrome.runtime.onMessage || { addListener() {}, removeListener() {} };
window.chrome.tabs = window.chrome.tabs || { onUpdated: { addListener() {}, removeListener() {} } };
window.chrome.storage = window.chrome.storage || { local: { get: async () => ({}), set: async () => {} } };
`;

async function runSuite(chromePath, suiteArg) {
  const entryPath = path.isAbsolute(suiteArg) ? suiteArg : path.join(testDir, suiteArg);
  const suiteName = path.basename(entryPath);
  const lifecycleFactory = SUITE_LIFECYCLES[suiteName];
  let lifecycle = null;
  const built = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'iife',
    write: false,
    target: 'chrome120',
    loader: { '.css': 'empty' },
    define: {
      'process.env.NODE_ENV': '"test"',
      'window.location': 'location',
    },
    banner: { js: `(function(){\n${locationShim}\n` },
    footer: { js: `\n})();` },
    alias: {
      '@extension/shared': path.join(repoRoot, 'packages/shared'),
      '@extension/storage': path.join(repoRoot, 'packages/storage'),
      '@extension/env': path.join(repoRoot, 'packages/env'),
      '@src': path.join(repoRoot, 'pages/content/src'),
    },
    nodePaths: [
      path.join(repoRoot, 'node_modules'),
      path.join(repoRoot, 'pages/content/node_modules'),
    ],
  });

  const bundleCode = built.outputFiles[0].text;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-sa-dom-${process.pid}-`));
  let chromeProc = null;
  let server = null;

  try {
    if (lifecycleFactory) lifecycle = await lifecycleFactory();
    const report = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        server?.close();
        reject(new Error(`Timed out waiting for headless Chrome test report (${suiteName})`));
      }, 600000);

      server = http.createServer((req, res) => {
        if (req.url === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body>
<script>window.__testEnv = ${JSON.stringify(lifecycle?.env ?? {})};</script>
<script src="/bundle.js"></script>
<script>
window.addEventListener('error', e => {
  fetch('/report', { method: 'POST', body: JSON.stringify([{ name: 'uncaught', pass: false, error: String(e.error || e.message) }]) });
});
window.addEventListener('unhandledrejection', e => {
  fetch('/report', { method: 'POST', body: JSON.stringify([{ name: 'unhandledrejection', pass: false, error: String(e.reason) }]) });
});
const poll = setInterval(() => {
  if (window.__testsDone) {
    clearInterval(poll);
    fetch('/report', { method: 'POST', body: JSON.stringify(window.__testResults) });
  }
}, 50);
</script></body></html>`);
          return;
        }
        if (req.url === '/bundle.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(bundleCode);
          return;
        }
        if (req.url === '/report' && req.method === 'POST') {
          let body = '';
          req.on('data', c => (body += c));
          req.on('end', () => {
            res.writeHead(200);
            res.end('ok');
            clearTimeout(timeout);
            server.close();
            resolve(JSON.parse(body));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        const linuxCiFlags =
          process.platform === 'linux' &&
          (process.env.CI === 'true' || process.env.CHROME_NO_SANDBOX === '1' || process.getuid?.() === 0)
            ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
            : [];
        let settled = false;
        const stderrBuf = [];
        chromeProc = spawn(
          chromePath,
          [
            '--headless=new',
            '--disable-gpu',
            '--no-first-run',
            '--no-default-browser-check',
            ...linuxCiFlags,
            `--user-data-dir=${userDataDir}`,
            `http://127.0.0.1:${port}/`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' },
        );
        chromeProc.stderr?.on('data', chunk => {
          stderrBuf.push(chunk.toString('utf8'));
          if (stderrBuf.length > 30) stderrBuf.shift();
        });
        chromeProc.once('exit', (code, signal) => {
          if (!settled && server.listening) {
            settled = true;
            clearTimeout(timeout);
            server.close();
            reject(
              new Error(
                `Headless Chrome exited before posting test report (${suiteName}, code=${code}, signal=${signal}):
${stderrBuf.join('')}`,
              ),
            );
          }
        });
        server.once('close', () => {
          settled = true;
        });
      });
    });

    console.log(`\n=== ${suiteName} ===`);
    if (!Array.isArray(report) || report.length === 0) {
      throw new Error(`Suite ${suiteName} reported no tests; refusing to treat an empty report as a pass`);
    }
    let failed = 0;
    for (const item of report) {
      console.log(`${item.pass ? 'PASS' : 'FAIL'}: ${item.name}`);
      if (!item.pass) {
        failed++;
        console.error(item.error);
      }
    }
    console.log(`Suite ${suiteName}: Total ${report.length}, Passed ${report.length - failed}, Failed ${failed}`);
    return { total: report.length, failed };
  } finally {
    try {
      await stopChromeTree(chromeProc);
      fs.rmSync(userDataDir, { recursive: true, force: true });
      if (fs.existsSync(userDataDir)) throw new Error(`Test Chrome profile remains after cleanup: ${userDataDir}`);
    } finally {
      if (lifecycle) await lifecycle.stop();
    }
  }
}

const suites = process.argv.slice(2);
const targets = suites.length > 0 ? suites : ['aistudio.test.ts', 'aistudio-apps.test.ts', 'gemini.test.ts', 'gemini-navigation.test.ts', 'gemini-capsule-compat.test.ts', 'chatgpt.test.ts', 'mcp-error-propagation.test.ts', 'available-tools.test.tsx', 'instruction-manager.test.tsx', 'hybrid-closed-loop.test.ts', 'mcp-image-attachments.test.ts'];
const chromePath = findChromeBinary();
console.log(`Using Chrome binary: ${chromePath}`);

let grandTotal = 0;
let grandFailed = 0;
for (const suite of targets) {
  const { total, failed } = await runSuite(chromePath, suite);
  grandTotal += total;
  grandFailed += failed;
}

console.log(`\nAll suites: Total ${grandTotal}, Passed ${grandTotal - grandFailed}, Failed ${grandFailed}`);
process.exit(grandFailed > 0 ? 1 : 0);
