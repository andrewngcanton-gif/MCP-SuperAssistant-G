# Using WebCodex on Windows

<p align="center">
  <a href="WEBCODEX_WINDOWS.md">中文</a> &bull; <strong>English</strong>
</p>

<p align="center">
  <a href="README.md">Back to README</a> &bull; <a href="WEBCODEX_MACOS.en.md">macOS guide</a> &bull; <a href="WEBCODEX_LINUX.en.md">Linux guide</a>
</p>

**Prerequisites & connecting**: Install and sign in to **[WebCodex Desktop](https://github.com/yyjeqhc/webcodex)** (tested on Windows with **[v0.5.0](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.0)** and compatible with **[v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1)**), add at least one local project folder, and have Node.js installed. Once any option below starts the local Proxy, the extension's `Default` profile already targets **SSE** at `http://localhost:3006/sse` (if you changed the Proxy port, click the sidebar gear `⚙` → **Manage in Settings** to update it), click **Reconnect**, and verify the WebCodex tools are enabled in the **Tools** tab.

> **Note on `v0.5.0` vs `v0.5.1` tool count**: With `"X-WebCodex-MCP-Surface": "cli"`, `v0.5.0` exposes 17 tools, whereas `v0.5.1` exposes 9 core tools (`list_projects`, `run_shell`, `observe_jobs`, `stop_job`, `search_project_texts`, `read_files`, `edit_project_files`, `read_tool_manifest`, `call_runtime_tool`) with specialized tools available via `read_tool_manifest` + `call_runtime_tool`. Built-in extension meta-tools (`get_tool_schema`, `tool_lookup`) are handled locally in the content script and do not appear in the server tool list. Both versions work directly with the extension (including **Use RTK with WebCodex**).

---

## 1. One-click headless auto-start for WebCodex CLI & local Proxy (recommended)

**One cross-platform script + one hidden Scheduled Task**: silently launches **both** **WebCodex (`webcodex-server` + `webcodex-runner`)** and the **local SSE Proxy** after Windows sign-in — **no WebCodex Desktop window, no open terminal window, and zero manual path editing**. It reuses Desktop's env, runner config, and token while skipping its WebView2 GUI (~**480 MB** RAM saved; works in both **Windows PowerShell 5.1** and **PowerShell 7**).

Launch WebCodex Desktop at least once, sign in, and add your project(s) so it generates `desktop-state.json`, `webcodex.env`, `runner.toml`, and `webcodex-user-token`.

**When using headless mode, stop Desktop's local runtime and quit Desktop first.** In addition to disabling window auto-start on login, also check **runtime auto-start**. Even when the Desktop window stays closed, Desktop's `WebCodex-user-…-WebCodexServer…` and `WebCodex-user-…-WebCodexRunner…` Scheduled Tasks may still start background processes at sign-in. List them with the command below, inspect their **Actions** in Task Scheduler, and disable the tasks managing your active WebCodex runtime:

```powershell
Get-ScheduledTask -TaskName 'WebCodex-user-*' -ErrorAction SilentlyContinue | Select-Object TaskName, State
```

The upstream WebCodex port comes from your local config (`webcodex.env` or `desktop-state.json`). If a server is already listening on that port, the headless task skips starting its own server and runner. If you prefer Desktop to keep running those two services, use the Proxy-only option in Section 2 instead.

If your legacy `.ps1` split tasks are already working fine, you can keep using them. To migrate from the legacy `.ps1` setup to headless mode, stop and disable both `WebCodexCLI` and `McpSuperAssistantProxy` and confirm the `webcodex-server`, `webcodex-runner`, and local Proxy processes they started have exited before running `--install-headless` (the installer automatically checks only `McpSuperAssistantWebCodex` and `McpSuperAssistantProxy` in root `\`, aborting before writing config or modifying tasks if either is `Running` or `Queued`; legacy `WebCodexCLI` must be checked and stopped manually).

Run these two lines in **PowerShell** to download the script and register + start the task (no admin required):

```powershell
irm https://raw.githubusercontent.com/andrewngcanton-gif/MCP-SuperAssistant-G/custom/scripts/webcodex/start-mcp-webcodex.mjs -OutFile "$env:USERPROFILE\start-mcp-webcodex.mjs"
node "$env:USERPROFILE\start-mcp-webcodex.mjs" --install-headless
```

- **Offline / manual copy**: open [scripts/webcodex/start-mcp-webcodex.mjs](scripts/webcodex/start-mcp-webcodex.mjs), copy its raw contents to `$env:USERPROFILE\start-mcp-webcodex.mjs`, then run the second line.
- **Logs**: `$env:USERPROFILE\mcp-superassistant\` (if you move WebCodex to a custom folder, stop the running task and confirm its processes have exited first, then set `$env:WEBCODEX_RUNTIME_DIR` and re-run `--install-headless`).
- **Remove auto-start tasks created by this script**: run `node "$env:USERPROFILE\start-mcp-webcodex.mjs" --uninstall` to remove login auto-start for the two root `\` tasks (`McpSuperAssistantWebCodex` and `McpSuperAssistantProxy`; this does not guarantee all previously launched child processes have exited — verify those separately if needed).

---

## 2. Lightweight option: Keep WebCodex Desktop (foreground or Proxy-only auto-start)

If you manage projects in **WebCodex Desktop**, you can keep its runtime auto-start enabled or start the upstream runtime on demand. Both options below reuse the same `$env:USERPROFILE\start-mcp-webcodex.mjs` and manage only the local Proxy. When switching to `--install-proxy` from headless mode or an older proxy task, stop only the launcher or proxy task being replaced (`McpSuperAssistantWebCodex` or the previous `McpSuperAssistantProxy`) and confirm its processes have exited — **keep WebCodex Desktop running** to provide the upstream service.

- **Foreground on demand** (keep the terminal open; refreshing pages or starting new chats reuses it):

  ```powershell
  node "$env:USERPROFILE\start-mcp-webcodex.mjs"
  ```

- **Silent background auto-start for Proxy only** (no terminal window; after sign-in, the Scheduled Task waits until the upstream `/mcp` endpoint responds over HTTP, then starts the local Proxy):

  ```powershell
  node "$env:USERPROFILE\start-mcp-webcodex.mjs" --install-proxy
  ```

### Check or repair an installed Scheduled Task

Set `$taskName` for your install mode and check both its current state and last run result in root folder `\` using PowerShell:

```powershell
$taskName = 'McpSuperAssistantWebCodex'  # Use McpSuperAssistantProxy for Proxy-only mode
Get-ScheduledTask -TaskPath '\' -TaskName $taskName | Select-Object TaskName, State
Get-ScheduledTaskInfo -TaskPath '\' -TaskName $taskName | Select-Object LastRunTime, LastTaskResult
```

If installation reported that the task started, yet it immediately returns to `Ready` with `LastTaskResult` `1` and writes no new log entries, treat that as a troubleshooting clue and inspect the task's **Actions** arguments in Task Scheduler. **Seeing `& '' ''` in the arguments confirms the empty-path bug from an older version of the script.** Once confirmed, **download the fixed script and re-run your original `--install-headless` or `--install-proxy` command** to overwrite the saved Windows Scheduled Task action.

Normally the task stays `Running`. Logs are saved in `$env:USERPROFILE\mcp-superassistant\` (`launcher.log` for headless mode, `proxy-watch.log` for Proxy-only mode). After connecting in the sidebar, run the read-only `list_projects` tool once to verify your projects are returned.

<details>
<summary>Optional: Environment variable overrides</summary>

- `$env:WEBCODEX_PORT = "60143"`: override the WebCodex port
- `$env:TOKEN_PATH = "full_path"`: pick a specific `webcodex-user-token` when multiple logins exist
- `$env:PROXY_PORT = "3006"`: change the local SSE proxy port
- `$env:WEBCODEX_RUNTIME_DIR = "path"`: point to a non-standard `webcodex-runtime` folder
- `$env:NO_START = "1"`: update config only without launching the proxy

</details>

---

## 3. Manual configuration

<details>
<summary>Expand manual `mcp-config.json` & `npx` instructions</summary>

If you maintain your own `mcp-config.json`, merge this `webcodex` entry into `mcpServers` (updating the port and `<your WebCodex token>`):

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

Where to get `<your WebCodex token>` (keep it local only — never commit it or share it publicly):
- Signed in with **WebCodex Desktop**: find `webcodex-user-token` under `%LOCALAPPDATA%\dev.webcodex.desktop\local-connections\` and copy its plain-text content;
- Or via WebCodex CLI: `webcodex login ... --print-mcp-config` / `webcodex share`.

Launch the proxy and leave it running:

```powershell
npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
```

</details>

---

<a id="webcodex-runner-config"></a>
<details>
<summary>Optional: WebCodex advanced config (runner.toml policy & RTK instructions, webcodex.env flags)</summary>

1. **`runner.toml` execution policy & RTK instruction injection** (find your exact file path with `Get-ChildItem "$env:LOCALAPPDATA\dev.webcodex.desktop\local-connections" -Recurse -File -Filter 'runner.toml' | Select-Object -ExpandProperty FullName`):

   - Recommended `[policy]` settings to enable `run_shell` safely within configured project roots:

     ```toml
     [policy]
     allow_raw_shell = true
     allow_cwd_anywhere = false
     allowed_roots = ['D:\your-projects-root']
     max_timeout_secs = 3600
     max_output_bytes = 262144
     ```

   - **Pair with [Optional WebCodex RTK guidance](README.md#new-features-and-improvements)**: On the `v0.5.1` `cli` 9-tool surface, turning on **Use RTK with WebCodex** in the extension sidebar directly injects `run_shell` RTK rules (no `work_on_project` needed). When using a surface that exposes `work_on_project` (`v0.5.0` or `adaptive`), you can also create `rtk-instructions.md` next to `runner.toml` and attach it via `[instructions].files` so `work_on_project` returns the compression rules too:

     ```toml
     [instructions]
     files = ['<path to your local-connections dir>\rtk-instructions.md']
     ```

     Example `rtk-instructions.md`:

     ```markdown
     # RTK output compression

     - When running supported commands on this Runner that produce verbose human-readable output, compress output with RTK before returning it: prefix the command with `rtk` in `run_shell` (e.g. `rtk git log -12`), or if `run_shell` is disabled, call `run_process` with `executable: "rtk"` and pass the original command and arguments in `args`. Use original commands for short outputs or unsupported commands.
     - Always run original commands for machine-readable output, structured verification evidence, full logs, releases, security checks, forensics, or hashes; inspect full output if compressed summary is insufficient.
     - Keep telemetry disabled; only run `rtk trust` with explicit user consent.
     ```

2. **`webcodex.env` server-side compact & compatibility flags** (on Windows, located at `%LOCALAPPDATA%\dev.webcodex.desktop\runtime\local\webcodex.env`; restart WebCodex server after editing):

   ```ini
   WEBCODEX_MCP_COMPACT_SCHEMAS=true
   WEBCODEX_MCP_TEXT_JSON_COMPAT=true
   ```

</details>
