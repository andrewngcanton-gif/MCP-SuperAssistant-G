# MCP SuperAssistant G

<p align="center">
  <img src="chrome-extension/public/superassistant-banner.svg" alt="MCP SuperAssistant G banner" width="640">
</p>

<p align="center">
  <strong>English</strong> &bull; <a href="README.zh-CN.md"><strong>中文文档 / Chinese README</strong></a>
</p>

<p align="center">
  Turn your Google AI Studio and Gemini Web subscription into a hands-free local AI coding agent with zero API-billing anxiety.
</p>

<p align="center">
  把 Gemini 网页版 / Google AI Studio 订阅变成本地 coding agent：自动读码、改文件、跑构建和测试，不用额外付 API 账单。<a href="README.zh-CN.md">中文安装与使用说明 →</a>
</p>

<p align="center">
  <a href="https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases"><strong>Download latest Chrome extension (.zip)</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#install-in-chrome">3-minute quick start</a>
  &nbsp;&bull;&nbsp;
  <a href="#changelog">Changelog</a>
</p>

This project supports and acknowledges the LINUX DO community. Thank you for giving developers a place to share their work and learn from one another. [LINUX DO](https://linux.do/)

## Contents

- [Why MCP SuperAssistant G](#why-mcp-superassistant-g)
- [Comparison](#comparison)
  - [How is this different from Gemini Agent?](#how-is-this-different-from-gemini-agent)
- [Install in Chrome](#install-in-chrome)
  - [1. Download the prebuilt extension (recommended)](#1-download-the-prebuilt-extension-recommended)
  - [2. Load the unpacked extension](#2-load-the-unpacked-extension)
  - [3. Connect an MCP server](#3-connect-an-mcp-server)
    - [Connect WebCodex](#connect-webcodex)
  - [4. Test and update](#4-test-and-update)
- [New features and improvements](#new-features-and-improvements)
- [Bug fixes](#bug-fixes)
- [Changelog](#changelog)
- [Known issues](#known-issues)
- [License](#license)

## Why MCP SuperAssistant G

**MCP SuperAssistant G** is a community-enhanced Chrome extension (based on [MCP SuperAssistant v0.7.3](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3)) that plugs an existing model subscription straight into your local projects. Three core value pillars:

1. **Zero API-bill anxiety with top long-context models.** Reuse the Google AI Studio free quota or your existing Gemini Web subscription with no separate API spend. Built-in **Compact** instructions keep context lean, and optional **RTK** compression trims verbose terminal output on noisy commands such as search, tests, and builds (see [RTK_GUIDE.en.md](RTK_GUIDE.en.md)).
2. **A hands-free multi-turn loop hardened for Gemini & AI Studio.** Batches concurrent and slow (>60s) tool calls, fixes cross-turn repeated execution and stalled auto-submit, blocks historical replays, isolates results when switching chats, and aborts auto-submit while you edit the composer draft.
3. **Zero-build `.zip` install that works with any MCP server.** Extract the `.zip` and load it in Chrome with no Git or pnpm source build; built-in Windows, macOS, and Linux launcher scripts wire up WebCodex, and any standard MCP server works too.

## Comparison

| Scenario / Experience | Manual copy-paste | **MCP SuperAssistant G** |
| --- | --- | --- |
| **Multi-turn & concurrent tool calls** | Hand-carry every step—slow and error-prone | Waits for the whole batch (incl. >60s calls) then sends one combined result, fully automatic |
| **Reloading or browsing historical chats** | Rely entirely on manual re-sends | Blocks historical replays and remounted old cards; switching chats cancels stale results |
| **Token & context cost** | Re-send full instructions every turn | Compact instructions + optional RTK compression for verbose CLI outputs |
| **Localization, AI Studio Build/Apps & setup** | — | ZH/EN UI, AI Studio Build/Apps support, and a `.zip` you can load without building |

### How is this different from Gemini Agent?

Gemini Agent runs in Google's cloud with a fixed model. MCP SuperAssistant G runs in your local Chrome and connects the chat you already use to your local projects. They solve different problems and can be used together.

| | **MCP SuperAssistant G** | Gemini Agent (web) |
| --- | --- | --- |
| **Where it runs** | Local Chrome extension + local proxy | Google cloud environment |
| **Model choice** | Any model available in Gemini Web / AI Studio (currently e.g. Neon, Carbon), incl. AI Studio's per-model quota | Fixed by Google's agent runtime (currently Hydrogen) |
| **Local project & shell** | Direct access via WebCodex / any local MCP server: read, edit, build, test | No direct access; local files require exposing a local MCP server through a public HTTPS tunnel (e.g. Cloudflare Tunnel) with OAuth |
| **Local MCP servers** | Any standard MCP server on your machine, no public port, no tunnel, no OAuth | Remote HTTPS MCP connectors only; localhost / stdio cannot connect directly |
| **Quota** | Your existing Gemini subscription / AI Studio free quota, no separate API bill | Web Gemini usage quota |
| **Platforms** | Chrome on Windows / macOS / Linux, zero-build `.zip` | Web / mobile / desktop apps, rolling out by region |
| **Best for** | Local coding loop: read code → edit → run builds/tests → feed results back | Background tasks and Google Workspace (Gmail / Calendar / Drive) |

Antigravity is Google's developer IDE/agent for local projects. MCP SuperAssistant G is for people who prefer working in Gemini Web / AI Studio — reusing that subscription and quota, with any local MCP server, and no tunnel to maintain.

## Install in Chrome

### 1. Download the prebuilt extension (recommended)

1. Download the latest **`mcp-superassistant-g-vX.Y.Z-chrome.zip`** from [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) (shared across Windows, macOS, and Linux Chrome).
2. Extract the archive into a **permanent** folder (for example `mcp-superassistant-g/`, not a temporary folder that might be cleaned up).

> [!NOTE]
> **There is no `dist/` subfolder after unzipping—this is intentional**: the Release `.zip` packages the built files directly at the archive root, so **`manifest.json`** sits right inside the extracted folder. You also **do not need Git or pnpm** for the prebuilt package; Node.js is only required if you launch the local proxy with `npx`.

If you want to track the latest commits or build locally, see **[Build from Source Guide (BUILD_FROM_SOURCE.en.md)](BUILD_FROM_SOURCE.en.md)**.

### 2. Load the unpacked extension

1. Open `chrome://extensions/` and turn on **Developer mode**.
2. If you have the upstream extension or another build installed, disable those copies to avoid running two content scripts on the same site.
3. Click **Load unpacked** and select the directory that directly contains `manifest.json`:
   - **Prebuilt Release zip**: select the extracted folder itself;
   - **Built from source**: select `MCP-SuperAssistant-G/dist`.
4. Open a Gemini or Google AI Studio chat. Refresh any chat tab that was already open and look for the **MCP** button near the composer or the sidebar.

### 3. Connect an MCP server

> [!TIP]
> **Using WebCodex only? You can skip this section** and jump straight to **[Connect WebCodex](#connect-webcodex)** below (the launcher script configures the local proxy automatically, and the extension's `Default` profile connects out of the box).

If you are not using WebCodex—or want to combine WebCodex with other MCP servers—choose the option that fits your setup:

**a. Connecting to a single network MCP server (or switching between multiple network servers one at a time)**

If your MCP server exposes a `Streamable HTTP`, `SSE`, or `WebSocket` endpoint (including remote servers requiring a **Bearer Token** or **Custom HTTP Headers**), **no proxy is needed**—configure it directly in the extension:

- Click the sidebar gear icon `⚙` → **Manage in Settings** (or right-click the extension icon → **Options**).
- Edit `Default` or click **+ New Profile**, enter the transport type, server URL, and optional auth settings, then click **Save & Reconnect**.
- If you add multiple network profiles, switch between them anytime from the **Server Profile** dropdown under the sidebar gear `⚙`; tools refresh automatically.

<details>
<summary>Expand: multi-profile auth details, troubleshooting, and existing-user upgrade notes</summary>

**Upgrading from an older version (existing users)** — your legacy URL and transport migrate automatically into the active **`Default`** profile:

- **Local loopback MCP (`localhost` / `127.0.0.1` / `[::1]`, e.g., WebCodex or local proxy):** **No action needed.** Your existing setup becomes `Default` and connects automatically.
- **Non-local HTTP/HTTPS MCP (LAN IP or remote domain):** Also migrates to `Default`. If the extension does not yet hold host permission for that origin, click **Fix in Settings → Grant Permission & Reconnect** once (`ws://` / `wss://` does not require HTTP host permission).

> **Security & UI note:** For credential isolation, Bearer tokens (an accidental `Bearer ` prefix is stripped automatically) and custom HTTP headers stay in extension-isolated storage and are never exposed to web pages. The sidebar gear `⚙` keeps only profile switching and **Reconnect**—use **Manage in Settings** to edit `Default`. `WebSocket` does not support tokens or custom headers; prefer `https://` for non-local hosts; `401` / `403` auth errors latch clearly until fixed via **Fix in Settings → Save & Reconnect**.

**Direct configuration vs. Proxy (quick reference)** — the extension connects to **one active MCP endpoint at a time** and cannot spawn local `stdio` subprocesses:

| Scenario | Recommended setup | Notes |
| --- | --- | --- |
| **Single** network MCP server (`Streamable HTTP` / `SSE` / `WebSocket`, with or without auth) | **Configure directly** | Set URL and auth directly in Extension Settings—no proxy needed |
| **Multiple** network MCP servers used **one at a time** | **Multiple profiles** | Create profiles in Extension Settings and switch from the sidebar dropdown |
| **Multiple** MCP servers needed **simultaneously in the same chat** (including WebCodex + others) | **Use a proxy** | Aggregate them behind `mcp-superassistant-proxy` into one local URL |
| Local **`stdio`** MCP servers (even a single one) | **Use a proxy** | Bridge local `stdio` processes to `SSE` / `Streamable HTTP` / `WebSocket` via a proxy |

</details>

**b. Aggregating multiple MCP servers (`stdio`, non-`stdio`, or WebCodex + others), or using local `stdio` MCP**

Browser extensions cannot launch local `stdio` processes and connect to one active MCP endpoint at a time. To run local `stdio` tools or expose **multiple MCP servers simultaneously in the same chat**, aggregate them with the upstream MCP SuperAssistant Proxy:

- Prepare your own `mcp-config.json` with the server entries supplied by your tools in `mcpServers`.
- In a terminal in the same directory as that config, run this command and leave the proxy running:

  ```bash
  npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
  ```

- The extension's `Default` profile already targets **SSE** at `http://localhost:3006/sse` (click the sidebar gear `⚙` → **Manage in Settings** if you changed the port), then click **Reconnect**. Once it says **Connected**, check the **Tools** tab to see that the tools you need are enabled.

See the [upstream proxy guide](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3#connecting-to-local-proxy-server) for example server configurations and other transports.

#### Connect WebCodex

[WebCodex](https://github.com/yyjeqhc/webcodex) ([v0.5.0](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.0) tested on Windows and compatible with [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1); [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1) tested on macOS and Ubuntu 24.04 x86_64) exposes your local project folders as MCP tools (reading files, searching code, running shell commands) so web chats like Gemini and Google AI Studio can work directly with your local codebase.

The connection chain looks like this (the local proxy bridges SSE for the extension to WebCodex's `/mcp` Streamable HTTP endpoint):

```text
Web AI (Gemini / AI Studio) ←→ Browser Extension ←→ Local Proxy (SSE) ←→ WebCodex (Local Projects)
```

**Prerequisites**: Sign in to WebCodex (Desktop, or Server and Runner on Linux), configure the project folder(s) you want the AI to access, and confirm the Runner shows **Connected**. Then pick your OS guide below:

- **[macOS Guide (WEBCODEX_MACOS.en.md)](WEBCODEX_MACOS.en.md)** — two-line setup using the shared cross-platform script with `launchd` headless CLI + Proxy auto-start, plus Desktop, manual, and advanced options.
- **[Windows Guide (WEBCODEX_WINDOWS.en.md)](WEBCODEX_WINDOWS.en.md)** — two-line setup using the shared cross-platform script with headless CLI + Proxy auto-start (saves ~480 MB RAM), plus Desktop, manual, and advanced options.
- **[Linux Guide (WEBCODEX_LINUX.en.md)](WEBCODEX_LINUX.en.md)** — standalone `systemd --user` launcher (`start-mcp-webcodex-linux.mjs`) for Linux; WebCodex `v0.5.1` ships an official Linux runtime archive with no official Linux Desktop installer yet.
- **[RTK Output Compression Guide (RTK_GUIDE.en.md)](RTK_GUIDE.en.md)** — 3-step setup for Windows, macOS, and Linux, sidebar toggle walkthrough, and savings verification (`v0.5.0` / `v0.5.1`, shares stats with Codex CLI).

Once the proxy is running, verify that the default profile uses **SSE** at `http://localhost:3006/sse` (click the sidebar gear `⚙` → **Manage in Settings** if needed), click **Reconnect**, and check the WebCodex tools in the **Tools** tab.

### 4. Test and update

- Open the **MCP** menu by the composer, click **Insert** to add MCP Instructions, and send them with a read-only test request (with WebCodex, ask it to list your projects to verify `list_projects`). When the model produces a tool card, click **Run** to test it manually before enabling any automatic execution, insertion, or submission.

> [!TIP]
> **Best experience**: Once your first tool call succeeds, turning on all three auto options (**Auto Execute**, **Auto Insert**, and **Auto Submit**) gives the smoothest end-to-end multi-turn workflow.

- To update:
  - **Prebuilt Release zip**: download the newer `.zip`, extract it over the same folder, click **Reload** for this extension in `chrome://extensions/`, and refresh open chat tabs.
  - **Built from source**: see [Update and rebuild](BUILD_FROM_SOURCE.en.md#update-and-rebuild).
  - If you see `Extension context is invalid`, refresh the chat tab to load the current content script.

## New features and improvements

- **Multi-profile MCP server configuration, Bearer Token & custom HTTP headers.** Manage multiple `Streamable HTTP`, `SSE`, and `WebSocket` MCP profiles in Extension Settings with Bearer Token normalization and validated custom HTTP headers; credentials stay in extension-isolated IndexedDB storage and are never exposed to web pages, the sidebar gear menu `⚙` switches profiles safely, legacy configs migrate losslessly to `Default`, and `401`/`403` error latching plus revision guards prevent cross-profile drift (see [MCP server profiles guide](CUSTOMIZATIONS.en.md#mcp-server-profiles-guide)).
- **Automatic MCP image attachments on Gemini & AI Studio.** Previews PNG / JPEG / WebP image results on tool cards and attaches them straight into the native composer with targeted retry—no base64 dumps and no broken image bubbles (Gemini & AI Studio only; verified image headers; ≤ 4 MiB/image, ≤ 4/result, ≤ 12 MiB & ≤ 8 images/batch; manual uploads unaffected).
- **Deep WebCodex integration, RTK output compression & multi-OS launchers.** Built-in guidance for WebCodex (`v0.5.0` / `v0.5.1`) search, batched range reads, edits, and multiline scripts; an optional **Instructions → Use RTK with WebCodex** sidebar toggle trims verbose CLI output on noisy commands such as search, tests, and builds (see [RTK_GUIDE.en.md](RTK_GUIDE.en.md)); and shared Windows/macOS plus standalone Linux `systemd --user` launcher scripts with dedicated setup guides.
- **Support for Google AI Studio Build / Apps.** Added `/app/apps` and `/apps/<id>` workspace support with multi-turn automatic tool loops and collapsible result bubbles in the left chat pane without touching the code editor.
- **Multi-preset Custom Instructions with cross-site sync & Import/Export.** Save, rename, delete, and switch up to 50 custom instruction presets in the sidebar—serialized through the background service worker into extension local storage (`chrome.storage.local`), migrating legacy per-site entries once, syncing live across tabs (such as Gemini and AI Studio), and supporting v1-compatible single-preset export plus full-bundle merge/replace import.
- **Automatic self-healing for unknown tools & Gemini format drift.** When a model wraps a built-in search (like `google:search`) or an invented tool name in MCP JSONL on AI Studio or Gemini, the extension immediately replies locally with valid enabled tools (up to 2 automatic rounds per task, zero proxy calls) instead of stalling at **Run**, and clicking **Run** manually works consistently across all three surfaces. On Gemini, drifted bare JSON / `tool_call` blocks (`args`, `arguments`, `params`, or `parameters`) and HTTP 400 (`-32602`) validation errors also recover cleanly without ever executing raw JSON directly.
- **Simplified Chinese & English UI.** Automatically follows your browser language by default and can be switched anytime in Sidebar **Settings** or Options with instant cross-tab sync (tool instructions sent to AI stay in English).
- **Lightweight `Remind` action in the hover menu.** When long chats cause formatting drift, insert a compact reminder chip that merges with your draft instead of re-sending full instructions (and removed the rarely used Tabs button).
- **Leaner Compact tool instructions & local self-correction.** Sends only core tools and required arguments upfront with on-demand discovery for the rest; normalizes prefixed meta-tools, intercepts hallucinated tool names locally with valid alternatives, and blocks meta-tool automation when all tools are disabled.
- **Ready-to-load cross-platform builds & multi-OS verification.** GitHub Actions builds and publishes cross-platform Chrome extension `.zip` packages for Windows, macOS, and Linux (no source build required), runs both macOS and Ubuntu 24.04 CI verification (including packaged `.zip` loading against a local SSE MCP server), and supports macOS `Cmd+Enter` submission.
- **Opt-in CrewDispatch proxy setup & refreshed icons/banner.** CrewDispatch defaults to off and can be enabled via the config generator when needed ([CrewDispatch setup](CUSTOMIZATIONS.en.md#crewdispatch-opt-in-proxy-configuration)), alongside updated MCP icons and a clean sidebar banner without external links.

## Bug fixes

<details>
<summary>Expand the full fix list (5 items)</summary>

- **Auto-execution no longer stalls at "Run" or triggers twice.** Fixed Gemini stalling at "Run" when reusing identical commands/`call_id`s across turns, sending repeated prompts (such as "Continue"), clicking **Redo**, or mounting cards before user bubbles—plus AI Studio stalls on first new-chat turns, long thinking phases, or late user-turn text; clicking **Run** manually while waiting no longer executes a second time.
- **Reliable multi-tool batching and auto-submit without premature sends or missed calls.** Concurrent calls in a single reply no longer freeze on a spinner or split prematurely; auto-submit waits for every active tool in the batch (including slow >60s calls) and waits for model generation to finish before sending one combined reply, with the duplicate Auto Submit delay removed.
- **Historical replay protection, cross-chat isolation, and draft safety.** Reloading or reopening historical Gemini / AI Studio chats never auto-runs old cards (manual **Run** still works); switching conversations while tools run or await delivery immediately cancels stale results so nothing leaks across chats; editing the composer draft aborts auto-submit; and legitimate first-turn formal ID assignments or sidebar toggles preserve delivery.
- **Manual instruction merging, locale-agnostic Gemini controls, shortcuts, and composer layout fixes.** Native Gemini Send/`Enter` and AI Studio `Ctrl+Enter` (plus macOS `Cmd+Enter`) now merge pending MCP Instructions while keeping plain `Enter` as a newline in default mode; Gemini Send/Stop detection now relies on icon semantics and strict composer scoping so non-English locales (such as Japanese or French) work reliably without matching sidebar or dialog icons; multiline drafts preserve line breaks and append chips after the trailing paragraph instead of between paragraphs or crushing the cursor; and the sidebar hides cleanly on Gemini `/usage` pages.
- **Layered 120s timeouts, accurate error handling, stream banners, and cleaner bubble rendering.** Tool calls use layered timeouts (120s SDK call, 8s health ping, 133s IPC bridge, 138s queue guard) so slow calls are no longer resent after 30s or mistaken for disconnects, and timeout errors report waited duration and instruct the model to check status/output before retrying; structured server 400 validation schemas stay verbatim and parser unescaping preserves regex/newline escapes; interrupted calls clear their spinner and auto-clear the orange abrupt-stream warning once recovered; literal `<system>` tags in tool output or user prompts no longer mis-fold as MCP context; and Gemini instructions, reminder, and result bubbles no longer duplicate screen-reader prefixes, collapse line breaks, leave dangling `---` dividers, collapse **Remind** into empty cards, or lose contrast on dark surfaces.

</details>

## Changelog

### v0.3.9 (2027-01-02)

- **Improved trailing-fence cleanup and Gemini auto-retry for broken calls with prose.** Now handles inline-glued closing fences (including single-line and multi-call endings, e.g. ```` }``` 방 ````) and short punctuation/dash/ellipsis suffixes (e.g. ```` ```。 ````, ```` ``` — ````) while tightening the cap to 12 characters to reject quotes, code symbols, and long prose. On Gemini, full automation now also auto-retries once when explanatory text precedes a broken protocol block (broken calls never execute; normal code blocks and mixed calls stay protected).
- **Expanded automated regression coverage for recent releases.** Added unit and browser DOM tests covering multi-profile MCP server validation, profile-revision execution guards, and Gemini streaming recovery boundaries.

### v0.3.8 (2026-12-29)

- **Fewer Gemini auto-run stalls on format glitches and long scripts (#22).** Recovers cleanly when the model emits drifted shorthand/pseudo-JSONL calls, invents a tool name under an active MCP server, adds stray characters after a closing code fence, or drops newline/regex escapes inside long scripts; keeps cards and in-flight results intact across page re-renders, and fixes dark-on-dark recovery hints and lingering banners in light mode.
- **Fixed AI Studio first-turn auto-submit when opening chats with `?model=...`.** Tool results are no longer dropped when a new-chat URL with query parameters transitions to its permanent chat ID.

> For earlier releases, see the [full changelog (CHANGELOG.en.md)](CHANGELOG.en.md); for deep customization, see [CUSTOMIZATIONS.en.md](CUSTOMIZATIONS.en.md).

## Known issues

- **Gemini may forget tool-calling rules in long chats.** If Gemini directly emits a bare `{"tool", "args"}` block (with or without a prior 400 error), an inline **Retry in MCP format** button appears immediately (and under full automation after an extension-sent tool result, full MCP instructions are automatically re-sent once); unknown-tool and HTTP 400 (`-32602`) argument errors independently trigger the same one-shot automatic or manual recovery. If the model stops attempting tool calls altogether, try **Remind** (**规则提醒**) from the **MCP** hover menu first, or in very long chats click **Insert** directly to re-send full instructions (~1k+ extra tokens, often cheaper than repeated schema lookups). Always re-send full instructions in a new chat or after changing enabled tools.
- **Tool calls can return HTTP 400 or time out.** On Gemini, structured HTTP 400 (`-32602`) invalid-parameter errors trigger full-instructions recovery (automatically once under full automation, or via an inline manual button). The MCP Instructions also explicitly tell the model to switch from WebCodex's `edit_project_files` to `run_shell` on the same server after the first error, if available. Single synchronous tool calls now wait up to **120 seconds** without 30s IPC resends or false disconnects; if a non-job tool exceeds 120s, the server command may still be running and the returned error explicitly instructs the model to check status or output before retrying.
- **Platform and browser support.** Currently tested and supported on Chrome for Windows 11 (with WebCodex v0.5.0 / v0.5.1), macOS Apple Silicon (with WebCodex v0.5.1), and Ubuntu 24.04 x86_64 (with the official WebCodex v0.5.1 Linux runtime archive; no official Linux Desktop installer yet; covered by automated macOS and Ubuntu CI verification). **Firefox is not currently supported.**

## License

This project (**MCP SuperAssistant G**) and its additions and modifications on the `custom` branch are licensed under the [GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE), Copyright (c) 2026 `andrewngcanton-gif`.

The upstream baseline is derived from [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant) (commit `30bb204`), whose original MIT License and copyright notice are preserved verbatim in [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT). Thanks to the upstream authors and contributors.

[`main` holds the upstream source snapshot, and `custom` is this project's default branch](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/compare/main...custom).

Bug reports and suggestions are welcome via [GitHub Issues](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/issues). External code pull requests are not currently accepted; see [CONTRIBUTING.md](CONTRIBUTING.md) for details.
