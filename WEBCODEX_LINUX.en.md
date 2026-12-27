# Using WebCodex on Linux

<p align="center">
  <a href="WEBCODEX_LINUX.md">中文</a> &bull; <strong>English</strong>
</p>

<p align="center">
  <a href="README.md">Back to README</a> &bull; <a href="WEBCODEX_WINDOWS.en.md">Windows guide</a> &bull; <a href="WEBCODEX_MACOS.en.md">macOS guide</a>
</p>

This guide covers Linux using the dedicated launcher `scripts/webcodex/start-mcp-webcodex-linux.mjs` (Windows and macOS continue to use the shared `scripts/webcodex/start-mcp-webcodex.mjs`, with no cross-platform coupling). Once the local Proxy is running via any method below, the extension's `Default` profile already targets **SSE** at `http://localhost:3006/sse` (if you changed the Proxy port, click the sidebar gear `⚙` → **Manage in Settings** to update it), click **Reconnect**, and confirm the WebCodex tools are enabled in the **Tools** tab.

> **Official Linux support status**: [WebCodex v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1) ships an official **Linux x64 runtime archive** (`webcodex`, `webcodex-server`, and `webcodex-runner`) and **does not yet provide an official Linux Desktop installer**. Native Linux Desktop is currently available only as a source preview build; this guide targets the official CLI and runtime archive.
>
> **Note on `v0.5.1` tool count**: With `"X-WebCodex-MCP-Surface": "cli"`, `v0.5.1` exposes 9 core tools (specialized tools remain accessible on demand via `read_tool_manifest` and `call_runtime_tool`); built-in extension meta-tools (`get_tool_schema`, `tool_lookup`) run locally and do not appear in the server tool list.

---

## 1. Prerequisites

1. **Node.js 22** (`22.13.0` or later, matching `.nvmrc`) and Chrome.
2. Download the official **Linux runtime archive** from [WebCodex Releases](https://github.com/yyjeqhc/webcodex/releases) (verified on Ubuntu 24.04 x86_64 with `v0.5.1`) and extract `webcodex`, `webcodex-server`, and `webcodex-runner` into the same directory.
3. Prepare the following three files (generated via WebCodex CLI or pointed to via environment variables):

   - `webcodex-user-token`: user authentication token after sign-in;
   - `webcodex.env`: server environment file (for example, `WEBCODEX_BIND=127.0.0.1:60143`);
   - `runner.toml`: runner configuration (including allowed project roots).

   By default, the launcher searches standard XDG locations (`$XDG_DATA_HOME/dev.webcodex.desktop`, `$XDG_CONFIG_HOME/webcodex`, and `$XDG_DATA_HOME/webcodex`). If your files reside elsewhere, set the corresponding environment variables in Section 4.

---

## 2. Install headless auto-start (recommended)

Run the following two commands in a Linux terminal to download the launcher and register the `systemd --user` service:

```bash
curl -fsSL https://raw.githubusercontent.com/andrewngcanton-gif/MCP-SuperAssistant-G/custom/scripts/webcodex/start-mcp-webcodex-linux.mjs -o ~/start-mcp-webcodex-linux.mjs
node ~/start-mcp-webcodex-linux.mjs --install-headless
```

- **Offline / manual copy**: open [scripts/webcodex/start-mcp-webcodex-linux.mjs](scripts/webcodex/start-mcp-webcodex-linux.mjs), save its contents to `~/start-mcp-webcodex-linux.mjs`, then run the second command.
- **Service behavior**: installs and enables `mcp-superassistant-webcodex.service` to launch **WebCodex Server, Runner, and the local Proxy** automatically at login. Re-running the install command after updating environment variables or runtime paths runs `daemon-reload`, `enable`, and `restart` in sequence so changes take effect immediately rather than keeping the previous process.
- **User tool `PATH`**: the generated unit includes `~/.local/bin` in `PATH` so `run_shell` can locate user-installed tools such as RTK.
- **Proxy-only auto-start**: if you manage WebCodex yourself (or run a source-preview Desktop build), install only the local Proxy service (`mcp-superassistant-proxy.service`):

  ```bash
  node ~/start-mcp-webcodex-linux.mjs --install-proxy
  ```

- **Preview and uninstall**: pass `--dry-run` to preview the generated systemd unit without modifying the system or config files; to stop and remove both user services, run:

  ```bash
  node ~/start-mcp-webcodex-linux.mjs --uninstall
  ```

---

## 3. Foreground mode & manual configuration

To run the local Proxy in the foreground or only write the config file:

```bash
# Run local Proxy in the foreground (press Ctrl+C to stop)
node ~/start-mcp-webcodex-linux.mjs

# Generate or update the proxy config without starting the Proxy
NO_START=1 node ~/start-mcp-webcodex-linux.mjs
```

<details>
<summary>Expand manual `mcp-config.json` & `npx` instructions</summary>

If you maintain your own `mcp-config.json`, merge the following entry (replacing the port and local token; never commit or share your token):

```json
{
  "mcpServers": {
    "webcodex": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:60143/mcp",
      "headers": {
        "X-WebCodex-MCP-Surface": "cli",
        "Authorization": "Bearer <your WebCodex token>"
      }
    }
  }
}
```

Start the local SSE Proxy manually:

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
```

</details>

---

## 4. Environment variables

| Variable | Purpose |
| --- | --- |
| `WEBCODEX_PORT` | Explicitly set the WebCodex listening port |
| `TOKEN_PATH` | Path to `webcodex-user-token` |
| `PROXY_PORT` | Local SSE Proxy port (default: `3006`) |
| `CONFIG_PATH` | Path to the generated proxy config (default: `$XDG_CONFIG_HOME/mcp-superassistant-webcodex.json`) |
| `WEBCODEX_RUNTIME_DIR` | Directory containing `webcodex-server` and `webcodex-runner` |
| `WEBCODEX_ENV_FILE` | Path to `webcodex.env` |
| `WEBCODEX_RUNNER_CONFIG` | Path to `runner.toml` |
| `NO_START=1` | Write or update the proxy config without starting the Proxy |

---

## 5. Port discovery & log troubleshooting

- **Port discovery**: the script checks explicit environment variables, configuration files, and active listening processes in order. Live process inspection tries `lsof` first and falls back to `ss -ltnp` when `lsof` is unavailable; it recognizes `127.0.0.1:PORT`, `[::1]:PORT`, `0.0.0.0:PORT`, `[::]:PORT`, and `*:PORT` listeners while preferring loopback addresses.
- **Config & log paths**:
  - Generated proxy config: `$XDG_CONFIG_HOME/mcp-superassistant-webcodex.json` (default `~/.config/mcp-superassistant-webcodex.json`);
  - Log directory: `$XDG_STATE_HOME/mcp-superassistant/` (default `~/.local/state/mcp-superassistant/`).
- **Inspect service status and logs** (replace with `mcp-superassistant-proxy.service` in Proxy-only mode):

  ```bash
  systemctl --user status mcp-superassistant-webcodex.service
  journalctl --user -u mcp-superassistant-webcodex.service -e
  ```

For the Ubuntu 24.04 verification scope and results, see [Testing & Verification Records (docs/testing.md)](docs/testing.md#验收记录).
