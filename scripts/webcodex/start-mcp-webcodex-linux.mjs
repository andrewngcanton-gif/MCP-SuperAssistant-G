#!/usr/bin/env node
// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later
//
// Linux-only WebCodex launcher. The shared start-mcp-webcodex.mjs covers
// Windows and macOS; this entry keeps the Linux XDG/systemd implementation
// standalone so the cross-platform launcher stays unchanged.

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const isLinux = process.platform === 'linux';
const scriptPath = path.resolve(fileURLToPath(import.meta.url));
const serverExeName = 'webcodex-server';
const runnerExeName = 'webcodex-runner';

const xdgConfigHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
const xdgDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
const xdgStateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
const desktopRoots = [
  path.join(xdgDataHome, 'dev.webcodex.desktop'),
  path.join(xdgConfigHome, 'webcodex'),
  path.join(xdgDataHome, 'webcodex'),
];
const defaultConfigPath = path.join(xdgConfigHome, 'mcp-superassistant-webcodex.json');
const logDir = path.join(xdgStateHome, 'mcp-superassistant');

const LINUX_HEADLESS_UNIT = 'mcp-superassistant-webcodex.service';
const LINUX_PROXY_UNIT = 'mcp-superassistant-proxy.service';

const stripBom = text => text.replace(/^\uFEFF/, '');

const readState = () => {
  for (const r of desktopRoots) {
    const stateFile = path.join(r, 'desktop-state.json');
    if (fs.existsSync(stateFile)) {
      try {
        return JSON.parse(stripBom(fs.readFileSync(stateFile, 'utf8')));
      } catch {}
    }
  }
  return null;
};

const walkFind = fileName => {
  const found = [];
  const walk = dir => {
    if (!fs.existsSync(dir)) return;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name === fileName) found.push(full);
    }
  };
  desktopRoots.forEach(walk);
  return found;
};

const findTokenPath = desktopState => {
  if (process.env.TOKEN_PATH) return process.env.TOKEN_PATH;
  if (desktopState?.runtime?.user_token_file && fs.existsSync(desktopState.runtime.user_token_file)) {
    return desktopState.runtime.user_token_file;
  }
  const found = walkFind('webcodex-user-token');
  if (found.length === 0) {
    throw new Error(
      'webcodex-user-token not found. Sign in to WebCodex Desktop once first, or set TOKEN_PATH to the token file.',
    );
  }
  if (found.length > 1) {
    throw new Error(
      `Multiple webcodex-user-token files found. Set TOKEN_PATH to one of:\n${found.map(p => '  ' + p).join('\n')}`,
    );
  }
  return found[0];
};

const findRunnerConfig = desktopState => {
  if (process.env.WEBCODEX_RUNNER_CONFIG) return process.env.WEBCODEX_RUNNER_CONFIG;
  if (desktopState?.runtime?.runner_config && fs.existsSync(desktopState.runtime.runner_config)) {
    return desktopState.runtime.runner_config;
  }
  return walkFind('runner.toml')[0] || null;
};

const findEnvFile = desktopState => {
  if (process.env.WEBCODEX_ENV_FILE) return process.env.WEBCODEX_ENV_FILE;
  if (desktopState?.runtime?.server_env_file && fs.existsSync(desktopState.runtime.server_env_file)) {
    return desktopState.runtime.server_env_file;
  }
  for (const r of desktopRoots) {
    for (const candidate of [path.join(r, 'runtime', 'local', 'webcodex.env'), path.join(r, 'webcodex.env')]) {
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
};

const matchPortInFile = file => {
  if (!file || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const urlMatch = text.match(/https?:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})/);
  if (urlMatch) return urlMatch[1];
  const bindMatch = text.match(/(?:^|\n)\s*(?:WEBCODEX_)?(?:BIND|ADDR|PORT)\s*=\s*"?(?:[^:\n]*:)?(\d{2,5})/);
  return bindMatch ? bindMatch[1] : null;
};

const detectLsofPort = () => {
  try {
    const out = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const candidates = [];
    for (const line of out.split(/\r?\n/)) {
      if (!/webcodex/i.test(line)) continue;
      const m = line.match(/(127\.0\.0\.1|localhost|\[::1\]|\*):(\d+)\s+\(LISTEN\)/);
      if (m) candidates.push({ host: m[1], port: m[2] });
    }
    const local = candidates.find(c => c.host !== '*') || candidates[0];
    return local ? local.port : null;
  } catch {
    return null;
  }
};

const parseAddressPort = token => {
  if (!token) return null;
  const bracketed = token.match(/^\[([^\]]+)\]:(\d+)$/);
  if (bracketed) return { host: bracketed[1], port: bracketed[2] };
  const plain = token.match(/^(.+):(\d+)$/);
  if (plain) return { host: plain[1], port: plain[2] };
  return null;
};

const isLoopbackAddress = host => {
  const h = String(host).toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.');
};

// Parse `ss -ltnp` output. Real ss prints IPv4 wildcard listeners as
// 0.0.0.0:PORT (and IPv6 wildcard as [::]:PORT), so accept every local-address
// form instead of only loopback or '*'.
export const parseSsListeners = output => {
  const listeners = [];
  for (const line of String(output).split(/\r?\n/)) {
    if (!/webcodex/i.test(line)) continue;
    const tokens = line.trim().split(/\s+/);
    let parsed = parseAddressPort(tokens[3]);
    if (!parsed) {
      for (const tok of tokens) {
        const candidate = parseAddressPort(tok);
        if (candidate) {
          parsed = candidate;
          break;
        }
      }
    }
    if (parsed) listeners.push({ host: parsed.host, port: parsed.port, loopback: isLoopbackAddress(parsed.host) });
  }
  return listeners;
};

// Prefer a loopback listener, but fall back to any listener (e.g. 0.0.0.0)
// so a wildcard-bound WebCodex server is still detected without lsof.
export const selectSsPort = listeners => {
  const local = listeners.find(l => l.loopback) || listeners[0];
  return local ? local.port : null;
};

const detectSsPort = () => {
  try {
    const out = execFileSync('ss', ['-ltnp'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return selectSsPort(parseSsListeners(out));
  } catch {
    return null;
  }
};

const detectPort = (desktopState, tokenPath, preferEnvFile) => {
  if (process.env.WEBCODEX_PORT) return { port: process.env.WEBCODEX_PORT, source: 'WEBCODEX_PORT env' };

  const envFile = findEnvFile(desktopState);
  if (preferEnvFile && envFile) {
    const envPort = matchPortInFile(envFile);
    if (envPort) return { port: envPort, source: envFile };
  }

  const stateUrl = desktopState?.runtime?.server_url;
  const stateMatch = typeof stateUrl === 'string' && stateUrl.match(/:(\d{2,5})(?:\/|$)/);
  if (stateMatch) return { port: stateMatch[1], source: 'desktop-state.json' };

  if (!preferEnvFile) {
    const lsofPort = detectLsofPort();
    if (lsofPort) return { port: lsofPort, source: 'lsof live process' };
    const ssPort = detectSsPort();
    if (ssPort) return { port: ssPort, source: 'ss live process' };
  }

  const files = [];
  const tokenDir = path.dirname(tokenPath);
  if (fs.existsSync(tokenDir)) {
    for (const f of fs.readdirSync(tokenDir)) {
      if (/\.(toml|json|env)$/i.test(f)) files.push(path.join(tokenDir, f));
    }
  }
  if (!preferEnvFile && envFile) files.push(envFile);

  for (const file of files) {
    const p = matchPortInFile(file);
    if (p) return { port: p, source: file };
  }
  return { port: '60143', source: 'default fallback' };
};

const syncConfig = (preferEnvFile = false, { dryRun = false } = {}) => {
  const desktopState = readState();
  const tokenPath = findTokenPath(desktopState);
  const token = fs.readFileSync(tokenPath, 'utf8').trim();
  if (!token) throw new Error(`The webcodex-user-token file is empty: ${tokenPath}`);

  const { port, source } = detectPort(desktopState, tokenPath, preferEnvFile);
  const proxyPort = process.env.PROXY_PORT || '3006';
  const cfgPath = process.env.CONFIG_PATH || defaultConfigPath;

  const prevRaw = fs.existsSync(cfgPath) ? stripBom(fs.readFileSync(cfgPath, 'utf8')) : '';
  const cfg = prevRaw ? JSON.parse(prevRaw) : { mcpServers: {} };
  cfg.mcpServers = cfg.mcpServers || {};
  cfg.mcpServers.webcodex = {
    type: 'streamable-http',
    url: `http://127.0.0.1:${port}/mcp`,
    headers: {
      'X-WebCodex-MCP-Surface': 'cli',
      Authorization: `Bearer ${token}`,
    },
  };
  const nextRaw = JSON.stringify(cfg, null, 2) + '\n';
  const updated = nextRaw !== prevRaw;
  if (updated && !dryRun) {
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, nextRaw, { encoding: 'utf8', mode: 0o600 });
  }
  return { desktopState, tokenPath, port, source, cfgPath, proxyPort, updated };
};

const detectRuntimeDir = () => {
  const envDir = process.env.WEBCODEX_RUNTIME_DIR?.replace(/^"+|"+$/g, '');
  if (envDir) {
    if (fs.existsSync(path.join(envDir, serverExeName))) return envDir;
    throw new Error(`WEBCODEX_RUNTIME_DIR does not contain ${serverExeName}: ${envDir}`);
  }

  const candidates = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    path.join(os.homedir(), '.local', 'bin'),
    '/usr/local/bin',
    '/usr/bin',
    path.join(xdgDataHome, 'webcodex', 'bin'),
    path.join(xdgDataHome, 'dev.webcodex.desktop', 'webcodex-runtime'),
    '/opt/webcodex',
    '/opt/webcodex/webcodex-runtime',
  ];
  try {
    const npmRoot = execFileSync('npm', ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (npmRoot) {
      const pkgDir = path.join(npmRoot, '@yyjeqhc', 'webcodex');
      candidates.push(pkgDir, path.join(pkgDir, 'bin'), path.join(pkgDir, 'native'));
    }
  } catch {}
  const seen = new Set();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (fs.existsSync(path.join(resolved, serverExeName)) && fs.existsSync(path.join(resolved, runnerExeName))) {
      return resolved;
    }
  }

  throw new Error(`Could not locate ${serverExeName} and ${runnerExeName}. Set WEBCODEX_RUNTIME_DIR and retry.`);
};

const isPortOpen = port =>
  new Promise(resolve => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = ok => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });

const isMcpHttpReady = port =>
  new Promise(resolve => {
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = http.get({ host: '127.0.0.1', port, path: '/mcp', timeout: 2000 }, res => {
      res.destroy();
      done(true);
    });
    req.on('timeout', () => {
      req.destroy();
      done(false);
    });
    req.on('error', () => done(false));
  });

const buildProxyInvocation = (cfgPath, proxyPort) => {
  const args = [
    '-y',
    '@srbhptl39/mcp-superassistant-proxy@0.1.9',
    '--config',
    cfgPath,
    '--outputTransport',
    'sse',
    '--port',
    proxyPort,
  ];
  const siblingNpx = path.join(path.dirname(process.execPath), 'npx');
  return { cmd: fs.existsSync(siblingNpx) ? siblingNpx : 'npx', args, opts: {} };
};

const spawnLogged = (cmd, args, logBase, extraOpts = {}) => {
  const outFd = fs.openSync(`${logBase}.log`, 'a');
  const errFd = fs.openSync(`${logBase}.err.log`, 'a');
  const proc = spawn(cmd, args, {
    stdio: ['ignore', outFd, errFd],
    detached: true,
    ...extraOpts,
  });
  fs.closeSync(outFd);
  fs.closeSync(errFd);
  return proc;
};

const killProcessTree = proc => {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    try {
      process.kill(-proc.pid, 'SIGTERM');
    } catch {
      proc.kill('SIGTERM');
    }
  } catch {}
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

export const systemdQuote = value => {
  const str = String(value);
  const escaped = str
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', () => '$$')
    .replaceAll('%', '%%');
  return /[\s"'\\$%]/.test(str) ? `"${escaped}"` : escaped;
};

export const systemdEnvEscape = value =>
  String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%');

export const buildLinuxPathEnv = (nodeDir, homeDir = os.homedir()) =>
  [
    ...new Set([
      nodeDir,
      path.join(homeDir, '.local', 'bin'),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ].filter(Boolean)),
  ].join(':');

export const buildLinuxSystemdUnit = ({ description, execArgs, envVars, outLog, errLog }) => {
  const execLine = execArgs.map(systemdQuote).join(' ');
  const envLines = Object.entries(envVars)
    .map(([k, v]) => `Environment="${systemdEnvEscape(`${k}=${v}`)}"`)
    .join('\n');
  return `[Unit]
Description=${description}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${execLine}
Restart=on-failure
RestartSec=5
${envLines}
StandardOutput=append:${systemdEnvEscape(outLog)}
StandardError=append:${systemdEnvEscape(errLog)}

[Install]
WantedBy=default.target
`;
};

const linuxSystemdUserDir = () => path.join(xdgConfigHome, 'systemd', 'user');
const linuxUnitPath = unit => path.join(linuxSystemdUserDir(), unit);

const collectLinuxForwardedEnv = () => {
  const out = {};
  for (const key of [
    'TOKEN_PATH',
    'WEBCODEX_PORT',
    'PROXY_PORT',
    'CONFIG_PATH',
    'WEBCODEX_ENV_FILE',
    'WEBCODEX_RUNNER_CONFIG',
  ]) {
    if (process.env[key]) out[key] = process.env[key];
  }
  return out;
};

const linuxDisableUnit = unit => {
  spawnSync('systemctl', ['--user', 'disable', '--now', unit], { stdio: 'ignore' });
};

// A plain `enable --now` leaves an already-running unit on its old definition,
// so reinstall must explicitly restart it after daemon-reload to apply new
// environment/runtime arguments. `restart` also starts the unit on first install.
export const systemdInstallCommands = unit => [
  ['--user', 'daemon-reload'],
  ['--user', 'enable', unit],
  ['--user', 'restart', unit],
];

const runSystemctlUser = args => {
  try {
    execFileSync('systemctl', args, { stdio: 'inherit' });
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim();
    throw new Error(`systemctl ${args.join(' ')} failed: ${detail}`);
  }
};

const installLinuxUnit = (unit, unitText) => {
  fs.mkdirSync(logDir, { recursive: true });
  fs.mkdirSync(linuxSystemdUserDir(), { recursive: true });
  const otherUnit = unit === LINUX_HEADLESS_UNIT ? LINUX_PROXY_UNIT : LINUX_HEADLESS_UNIT;
  linuxDisableUnit(otherUnit);
  if (fs.existsSync(linuxUnitPath(otherUnit))) fs.unlinkSync(linuxUnitPath(otherUnit));
  fs.writeFileSync(linuxUnitPath(unit), unitText, 'utf8');
  for (const args of systemdInstallCommands(unit)) runSystemctlUser(args);
  console.log(`Installed & started systemd user service: ${unit}`);
};

const installHeadless = async dryRun => {
  const runtimeDir = detectRuntimeDir();
  const info = syncConfig(true, { dryRun });
  const envFile = findEnvFile(info.desktopState);
  const runnerCfg = findRunnerConfig(info.desktopState);
  if (!envFile || !fs.existsSync(envFile)) {
    throw new Error(`webcodex.env not found (${envFile || 'missing'}). Launch WebCodex Desktop once first.`);
  }
  if (!runnerCfg || !fs.existsSync(runnerCfg)) {
    throw new Error(`runner.toml not found (${runnerCfg || 'missing'}). Add a project in WebCodex Desktop first.`);
  }

  console.log(`Runtime : ${runtimeDir}`);
  console.log(`EnvFile : ${envFile}`);
  console.log(`Runner  : ${runnerCfg}`);
  console.log(`Config  : ${info.cfgPath} (${dryRun ? 'dry-run' : info.updated ? 'updated' : 'unchanged'})`);
  console.log(`Logs    : ${logDir}`);

  if (await isPortOpen(Number(info.port))) {
    console.log(
      `Note: WebCodex port ${info.port} is currently open. If WebCodex Desktop or its background runtime is running, quit Desktop and disable its auto-start on login.`,
    );
  }

  const pathEnv = buildLinuxPathEnv(path.dirname(process.execPath));
  const unitPath = linuxUnitPath(LINUX_HEADLESS_UNIT);
  const unitText = buildLinuxSystemdUnit({
    description: 'MCP SuperAssistant G WebCodex CLI + Local SSE Proxy',
    execArgs: [process.execPath, scriptPath, '--headless'],
    envVars: {
      PATH: pathEnv,
      WEBCODEX_RUNTIME_DIR: runtimeDir,
      ...collectLinuxForwardedEnv(),
    },
    outLog: path.join(logDir, 'systemd-webcodex.log'),
    errLog: path.join(logDir, 'systemd-webcodex.err.log'),
  });
  if (dryRun) {
    console.log(`--- systemd user unit (${unitPath}) ---`);
    console.log(unitText.trimEnd());
    return;
  }
  installLinuxUnit(LINUX_HEADLESS_UNIT, unitText);
};

const installProxyOnly = async dryRun => {
  const info = syncConfig(false, { dryRun });
  console.log(`Token   : ${info.tokenPath}`);
  console.log(`WebCodex: http://127.0.0.1:${info.port}/mcp (from ${info.source})`);
  console.log(`Config  : ${info.cfgPath} (${dryRun ? 'dry-run' : info.updated ? 'updated' : 'unchanged'})`);
  console.log(`Proxy   : http://localhost:${info.proxyPort}/sse`);

  const pathEnv = buildLinuxPathEnv(path.dirname(process.execPath));
  const unitPath = linuxUnitPath(LINUX_PROXY_UNIT);
  const unitText = buildLinuxSystemdUnit({
    description: 'MCP SuperAssistant G Local SSE Proxy for WebCodex',
    execArgs: [process.execPath, scriptPath, '--watch'],
    envVars: {
      PATH: pathEnv,
      ...collectLinuxForwardedEnv(),
    },
    outLog: path.join(logDir, 'systemd-proxy.log'),
    errLog: path.join(logDir, 'systemd-proxy.err.log'),
  });
  if (dryRun) {
    console.log(`--- systemd user unit (${unitPath}) ---`);
    console.log(unitText.trimEnd());
    return;
  }
  installLinuxUnit(LINUX_PROXY_UNIT, unitText);
};

const uninstallAutoStart = async dryRun => {
  for (const unit of [LINUX_HEADLESS_UNIT, LINUX_PROXY_UNIT]) {
    const unitPath = linuxUnitPath(unit);
    if (dryRun) {
      console.log(`Would disable & remove: ${unitPath}`);
    } else {
      linuxDisableUnit(unit);
      if (fs.existsSync(unitPath)) fs.unlinkSync(unitPath);
    }
  }
  if (!dryRun) {
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' });
    console.log(`Removed systemd user services: ${LINUX_HEADLESS_UNIT}, ${LINUX_PROXY_UNIT}`);
  }
};

const runHeadlessLoop = async () => {
  const runtimeDir = detectRuntimeDir();
  const serverExe = path.join(runtimeDir, serverExeName);
  const runnerExe = path.join(runtimeDir, runnerExeName);
  fs.mkdirSync(logDir, { recursive: true });
  const logLine = msg =>
    fs.appendFileSync(path.join(logDir, 'launcher.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');

  let serverProc = null;
  let runnerProc = null;
  let proxyProc = null;
  let stopping = false;

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    logLine('Shutting down headless launcher...');
    for (const p of [proxyProc, runnerProc, serverProc]) {
      killProcessTree(p);
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  logLine(`Headless launcher started (${process.platform}, runtime=${runtimeDir}).`);
  while (!stopping) {
    try {
      const info = syncConfig(true);
      const port = Number(info.port);
      const proxyPort = Number(info.proxyPort);

      if (!serverProc && !(await isPortOpen(port))) {
        const envFile = findEnvFile(info.desktopState);
        if (!envFile || !fs.existsSync(envFile)) {
          logLine(`ERROR: missing webcodex.env (${envFile || 'not found'})`);
        } else {
          const p = spawnLogged(serverExe, ['--env-file', envFile], path.join(logDir, 'webcodex-server'));
          serverProc = p;
          logLine(`Started ${serverExeName} (PID ${p.pid}) on port ${port}`);
          p.once('exit', (code, sig) => {
            logLine(`${serverExeName} exited (code=${code}, signal=${sig})`);
            if (serverProc === p) serverProc = null;
          });
          for (let i = 0; i < 60 && !stopping; i++) {
            if (await isPortOpen(port)) break;
            await sleep(1000);
          }
        }
      }

      if (serverProc && !runnerProc && (await isPortOpen(port))) {
        const runnerCfg = findRunnerConfig(info.desktopState);
        if (!runnerCfg || !fs.existsSync(runnerCfg)) {
          logLine(`ERROR: missing runner.toml (${runnerCfg || 'not found'})`);
        } else {
          const p = spawnLogged(runnerExe, ['--config', runnerCfg], path.join(logDir, 'webcodex-runner'));
          runnerProc = p;
          logLine(`Started ${runnerExeName} (PID ${p.pid})`);
          p.once('exit', (code, sig) => {
            logLine(`${runnerExeName} exited (code=${code}, signal=${sig})`);
            if (runnerProc === p) runnerProc = null;
          });
        }
      }

      if (!proxyProc && !(await isPortOpen(proxyPort)) && (await isMcpHttpReady(port))) {
        const fresh = syncConfig(true);
        const inv = buildProxyInvocation(fresh.cfgPath, fresh.proxyPort);
        const p = spawnLogged(inv.cmd, inv.args, path.join(logDir, 'proxy'), inv.opts);
        proxyProc = p;
        logLine(`Started proxy (PID ${p.pid}) -> http://localhost:${fresh.proxyPort}/sse`);
        p.once('exit', (code, sig) => {
          logLine(`proxy exited (code=${code}, signal=${sig})`);
          if (proxyProc === p) proxyProc = null;
        });
      }
    } catch (err) {
      logLine(`ERROR: ${err?.message || err}`);
    }
    await sleep(5000);
  }
};

const runWatchLoop = async () => {
  fs.mkdirSync(logDir, { recursive: true });
  const logLine = msg =>
    fs.appendFileSync(path.join(logDir, 'proxy-watch.log'), `${new Date().toISOString()} ${msg}\n`, 'utf8');

  let proxyProc = null;
  let stopping = false;

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    killProcessTree(proxyProc);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  while (!stopping) {
    const proxyPort = process.env.PROXY_PORT || '3006';
    if (!proxyProc && !(await isPortOpen(Number(proxyPort)))) {
      try {
        const info = syncConfig(false);
        if (await isMcpHttpReady(Number(info.port))) {
          const inv = buildProxyInvocation(info.cfgPath, info.proxyPort);
          const p = spawnLogged(inv.cmd, inv.args, path.join(logDir, 'proxy'), inv.opts);
          proxyProc = p;
          logLine(`Started proxy (PID ${p.pid}) -> http://localhost:${info.proxyPort}/sse`);
          p.once('exit', (code, sig) => {
            logLine(`proxy exited (code=${code}, signal=${sig})`);
            if (proxyProc === p) proxyProc = null;
          });
        }
      } catch (err) {
        logLine(`ERROR: ${err?.message || err}`);
      }
    }
    await sleep(5000);
  }
};

const printHelp = () => {
  console.log(`Usage: node ${path.basename(scriptPath)} [mode] [--dry-run]

Linux-only launcher (Windows/macOS use start-mcp-webcodex.mjs).

Modes (default: foreground proxy with WebCodex Desktop):
  --install-headless   Install & start background WebCodex CLI + Proxy auto-start
  --install-proxy      Install & start background Proxy-only auto-start (for Desktop)
  --uninstall          Stop & remove installed systemd user units
  --headless           Run WebCodex Server + Runner + Proxy supervisor loop
  --watch              Run Proxy-only supervisor loop
  --dry-run            Preview changes without modifying OS tasks or config files
  -h, --help           Show this help

Optional env vars:
  WEBCODEX_PORT, TOKEN_PATH, PROXY_PORT, CONFIG_PATH,
  WEBCODEX_RUNTIME_DIR, WEBCODEX_RUNNER_CONFIG, WEBCODEX_ENV_FILE, NO_START=1`);
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === scriptPath;
if (isMain) (async () => {
  if (!isLinux) {
    throw new Error(
      `This launcher only supports Linux (current: ${process.platform}). Use start-mcp-webcodex.mjs on Windows or macOS.`,
    );
  }

  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');

  if (args.has('--help') || args.has('-h')) {
    printHelp();
    return;
  }
  if (args.has('--uninstall')) {
    await uninstallAutoStart(dryRun);
    return;
  }
  if (args.has('--install-headless')) {
    await installHeadless(dryRun);
    return;
  }
  if (args.has('--install-proxy')) {
    await installProxyOnly(dryRun);
    return;
  }
  if (args.has('--headless')) {
    await runHeadlessLoop();
    return;
  }
  if (args.has('--watch')) {
    await runWatchLoop();
    return;
  }

  const info = syncConfig(false, { dryRun });
  console.log(`Token   : ${info.tokenPath}`);
  console.log(`WebCodex: http://127.0.0.1:${info.port}/mcp (from ${info.source})`);
  console.log(`Config  : ${info.cfgPath} (${dryRun ? 'dry-run' : info.updated ? 'updated' : 'unchanged'})`);
  console.log(`Proxy   : http://localhost:${info.proxyPort}/sse`);

  if (dryRun || process.env.NO_START === '1') return;
  const inv = buildProxyInvocation(info.cfgPath, info.proxyPort);
  const res = spawnSync(inv.cmd, inv.args, { stdio: 'inherit', ...inv.opts });
  process.exit(res.status ?? 0);
})().catch(err => {
  console.error(err?.message || err);
  process.exit(1);
});
