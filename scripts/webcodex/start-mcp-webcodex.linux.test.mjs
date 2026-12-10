// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildLinuxPathEnv,
  buildLinuxSystemdUnit,
  parseSsListeners,
  selectSsPort,
  systemdEnvEscape,
  systemdInstallCommands,
  systemdQuote,
} from './start-mcp-webcodex-linux.mjs';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const launcherScript = path.join(scriptDir, 'start-mcp-webcodex-linux.mjs');

test('buildLinuxPathEnv includes ~/.local/bin so systemd user units can locate RTK', () => {
  const pathEnv = buildLinuxPathEnv('/usr/local/bin', '/home/ubuntu');
  const parts = pathEnv.split(':');
  assert.equal(parts[0], '/usr/local/bin');
  assert.ok(
    parts.some(p => p.replace(/\\/g, '/').endsWith('/home/ubuntu/.local/bin')),
    `expected ~/.local/bin in PATH: ${pathEnv}`,
  );
  assert.ok(parts.includes('/usr/bin'));
  assert.ok(parts.includes('/bin'));
  assert.equal(new Set(parts).size, parts.length, 'PATH entries should be deduplicated');
});

test('buildLinuxSystemdUnit escapes spaces, quotes, percent signs, and embeds RTK PATH', () => {
  const unit = buildLinuxSystemdUnit({
    description: 'MCP SuperAssistant G WebCodex CLI + Local SSE Proxy',
    execArgs: ['/usr/bin/node', '/home/user name/start-mcp-webcodex-linux.mjs', '--headless'],
    envVars: {
      PATH: '/usr/bin:/home/user name/.local/bin:/usr/local/bin:/bin',
      WEBCODEX_RUNTIME_DIR: '/opt/webcodex 100%',
    },
    outLog: '/home/user name/.local/state/mcp-superassistant/systemd-webcodex.log',
    errLog: '/home/user name/.local/state/mcp-superassistant/systemd-webcodex.err.log',
  });

  assert.ok(unit.includes('[Unit]'));
  assert.ok(unit.includes('[Service]'));
  assert.ok(unit.includes('[Install]\nWantedBy=default.target'));
  assert.ok(
    unit.includes('ExecStart=/usr/bin/node "/home/user name/start-mcp-webcodex-linux.mjs" --headless'),
  );
  assert.ok(unit.includes('Environment="PATH=/usr/bin:/home/user name/.local/bin:/usr/local/bin:/bin"'));
  assert.ok(unit.includes('Environment="WEBCODEX_RUNTIME_DIR=/opt/webcodex 100%%"'));
  assert.equal(systemdQuote('plain/path'), 'plain/path');
  assert.equal(systemdQuote('/a b/$100%'), '"/a b/$$100%%"');
  assert.equal(systemdEnvEscape('a"b%c'), 'a\\"b%%c');
});

test('parseSsListeners detects real IPv4 wildcard listeners printed by ss (0.0.0.0:PORT)', () => {
  const sample = [
    'State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process',
    'LISTEN 0      4096   0.0.0.0:38333       0.0.0.0:*    users:(("webcodex-server",pid=4242,fd=7))',
    'LISTEN 0      4096   [::]:38333          [::]:*       users:(("webcodex-server",pid=4242,fd=8))',
    'LISTEN 0      4096   127.0.0.1:60143     0.0.0.0:*    users:(("unrelated",pid=1,fd=3))',
  ].join('\n');

  const listeners = parseSsListeners(sample);
  assert.deepEqual(
    listeners.map(l => ({ host: l.host, port: l.port, loopback: l.loopback })),
    [
      { host: '0.0.0.0', port: '38333', loopback: false },
      { host: '::', port: '38333', loopback: false },
    ],
    'webcodex listeners on wildcard addresses must be parsed; unrelated processes ignored',
  );
  assert.equal(selectSsPort(listeners), '38333', 'must not fall back to the unrelated 60143 listener');
});

test('selectSsPort preserves loopback preference over wildcard listeners', () => {
  const sample = [
    'LISTEN 0 4096 0.0.0.0:38333 0.0.0.0:* users:(("webcodex-server",pid=10,fd=1))',
    'LISTEN 0 4096 127.0.0.1:39000 0.0.0.0:* users:(("webcodex-server",pid=10,fd=2))',
  ].join('\n');

  const listeners = parseSsListeners(sample);
  assert.equal(listeners.length, 2);
  assert.equal(selectSsPort(listeners), '39000');
});

test('selectSsPort falls back to a wildcard listener when no loopback listener exists', () => {
  const sample =
    'LISTEN 0 4096 *:40000 0.0.0.0:* users:(("webcodex-server",pid=11,fd=1))';
  const listeners = parseSsListeners(sample);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].loopback, false);
  assert.equal(selectSsPort(listeners), '40000');
});

test('selectSsPort treats IPv6 loopback ([::1]) as loopback', () => {
  const sample = [
    'LISTEN 0 4096 0.0.0.0:38333 0.0.0.0:* users:(("webcodex-server",pid=12,fd=1))',
    'LISTEN 0 4096 [::1]:39001 [::]:* users:(("webcodex-server",pid=12,fd=2))',
  ].join('\n');
  const listeners = parseSsListeners(sample);
  assert.equal(selectSsPort(listeners), '39001');
});

test('systemdInstallCommands restarts the unit so reinstall applies the new definition', () => {
  for (const unit of ['mcp-superassistant-webcodex.service', 'mcp-superassistant-proxy.service']) {
    const commands = systemdInstallCommands(unit);
    assert.deepEqual(commands, [
      ['--user', 'daemon-reload'],
      ['--user', 'enable', unit],
      ['--user', 'restart', unit],
    ]);
    const restartIndex = commands.findIndex(args => args.includes('restart'));
    const enableIndex = commands.findIndex(args => args.includes('enable'));
    assert.ok(restartIndex > enableIndex, 'restart must run after enable');
    assert.ok(restartIndex > 0, 'restart must be part of the install sequence, not only enable --now');
  }
});

test(
  'start-mcp-webcodex-linux.mjs CLI generates WebCodex proxy config and Linux systemd dry-run output',
  { skip: process.platform !== 'linux' ? 'Linux-only CLI integration' : false },
  () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-webcodex-test-'));
    try {
      const xdgConfig = path.join(tmpRoot, 'config');
      const xdgData = path.join(tmpRoot, 'data');
      const webcodexCfg = path.join(xdgConfig, 'webcodex');
      const runtimeDir = path.join(tmpRoot, 'runtime');
      fs.mkdirSync(webcodexCfg, { recursive: true });
      fs.mkdirSync(xdgData, { recursive: true });
      fs.mkdirSync(runtimeDir, { recursive: true });

      const tokenFile = path.join(webcodexCfg, 'webcodex-user-token');
      const envFile = path.join(webcodexCfg, 'webcodex.env');
      const runnerFile = path.join(webcodexCfg, 'runner.toml');
      const outConfig = path.join(tmpRoot, 'mcp-superassistant-webcodex.json');

      fs.writeFileSync(tokenFile, 'wc_pat_test_linux_token_123\n', 'utf8');
      fs.writeFileSync(envFile, 'WEBCODEX_BIND=127.0.0.1:58080\n', 'utf8');
      fs.writeFileSync(runnerFile, 'server_url = "http://127.0.0.1:58080"\n', 'utf8');

      fs.writeFileSync(path.join(runtimeDir, 'webcodex-server'), '', 'utf8');
      fs.writeFileSync(path.join(runtimeDir, 'webcodex-runner'), '', 'utf8');

      const baseEnv = {
        ...process.env,
        HOME: tmpRoot,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_STATE_HOME: path.join(tmpRoot, 'state'),
        TOKEN_PATH: tokenFile,
        WEBCODEX_ENV_FILE: envFile,
        WEBCODEX_RUNNER_CONFIG: runnerFile,
        WEBCODEX_RUNTIME_DIR: runtimeDir,
        CONFIG_PATH: outConfig,
        WEBCODEX_PORT: '58080',
        NO_START: '1',
      };

      const cfgRun = spawnSync(process.execPath, [launcherScript], { env: baseEnv, encoding: 'utf8' });
      assert.equal(cfgRun.status, 0, `expected exit 0, stderr=${cfgRun.stderr}`);
      const written = JSON.parse(fs.readFileSync(outConfig, 'utf8'));
      assert.equal(written.mcpServers.webcodex.type, 'streamable-http');
      assert.equal(written.mcpServers.webcodex.url, 'http://127.0.0.1:58080/mcp');
      assert.equal(written.mcpServers.webcodex.headers['X-WebCodex-MCP-Surface'], 'cli');
      assert.equal(written.mcpServers.webcodex.headers.Authorization, 'Bearer wc_pat_test_linux_token_123');

      const headlessDry = spawnSync(process.execPath, [launcherScript, '--install-headless', '--dry-run'], {
        env: baseEnv,
        encoding: 'utf8',
      });
      assert.equal(headlessDry.status, 0, `linux --install-headless --dry-run failed: ${headlessDry.stderr}`);
      assert.ok(headlessDry.stdout.includes('mcp-superassistant-webcodex.service'));
      assert.ok(headlessDry.stdout.includes('.local/bin'));
      assert.ok(headlessDry.stdout.includes('WEBCODEX_RUNTIME_DIR='));

      const proxyDry = spawnSync(process.execPath, [launcherScript, '--install-proxy', '--dry-run'], {
        env: baseEnv,
        encoding: 'utf8',
      });
      assert.equal(proxyDry.status, 0, `linux --install-proxy --dry-run failed: ${proxyDry.stderr}`);
      assert.ok(proxyDry.stdout.includes('mcp-superassistant-proxy.service'));
      assert.ok(proxyDry.stdout.includes('--watch'));

      const uninstallDry = spawnSync(process.execPath, [launcherScript, '--uninstall', '--dry-run'], {
        env: baseEnv,
        encoding: 'utf8',
      });
      assert.equal(uninstallDry.status, 0, `linux --uninstall --dry-run failed: ${uninstallDry.stderr}`);
      assert.ok(uninstallDry.stdout.includes('Would disable & remove:'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);

test(
  'start-mcp-webcodex-linux.mjs rejects non-Linux CLI execution clearly',
  { skip: process.platform === 'linux' ? 'covered on Linux by the CLI integration test' : false },
  () => {
    const run = spawnSync(process.execPath, [launcherScript, '--help'], { encoding: 'utf8' });
    assert.equal(run.status, 1, `expected exit 1, stdout=${run.stdout} stderr=${run.stderr}`);
    assert.match(run.stderr, /only supports Linux/i);
    assert.match(run.stderr, /start-mcp-webcodex\.mjs/);
  },
);
