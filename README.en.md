# MCP SuperAssistant G

<p align="center">
  <img src="chrome-extension/public/superassistant-banner.svg" alt="MCP SuperAssistant G banner" width="640">
</p>

<p align="center">
  <a href="README.md">中文</a> &bull; <strong>English</strong>
</p>

<p align="center">
  Turn your Google AI Studio and Gemini Web subscription into a hands-free local AI coding agent with zero API-billing anxiety—automatically looping through multi-turn read/search code → edit files → run builds/tests → feed results back.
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
3. **Zero-build `.zip` install that works with any MCP server.** Extract the `.zip` and load it in Chrome with no Git or pnpm source build; built-in Windows/macOS one-click scripts wire up WebCodex, and any standard MCP server works too.

## Comparison

| Scenario / Experience | Manual copy-paste | **MCP SuperAssistant G** |
| --- | --- | --- |
| **Multi-turn & concurrent tool calls** | Hand-carry every step—slow and error-prone | Waits for the whole batch (incl. >60s calls) then sends one combined result, fully automatic |
| **Reloading or browsing historical chats** | Rely entirely on manual re-sends | Blocks historical replays and remounted old cards; switching chats cancels stale results |
| **Token & context cost** | Re-send full instructions every turn | Compact instructions + optional RTK compression for verbose CLI outputs |
| **Localization, AI Studio Build/Apps & setup** | — | ZH/EN UI, AI Studio Build/Apps support, and a `.zip` you can load without building |

## Install in Chrome

### 1. Download the prebuilt extension (recommended)

1. Download the latest **`mcp-superassistant-g-vX.Y.Z-chrome.zip`** from [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) (shared across Windows and macOS Chrome).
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

If you already have an MCP endpoint that the extension can reach, enter its transport type and URL in the sidebar. For local `stdio` tools or to expose multiple servers through one endpoint, use the upstream MCP SuperAssistant Proxy.

1. Prepare your own `mcp-config.json` with the server entries supplied by your tools in `mcpServers`.
2. In a terminal in the same directory as that config, run this command and leave the proxy running.

   ```bash
   npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
   ```

3. Open the extension sidebar's connection settings. Choose **SSE**, enter `http://localhost:3006/sse` as **Server URI**, and click **Connect**. Once it says **Connected**, check the **Tools** tab to see that the tools you need are enabled.

See the [upstream proxy guide](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3#connecting-to-local-proxy-server) for example server configurations and other transports.

#### Connect WebCodex

[WebCodex](https://github.com/yyjeqhc/webcodex) ([v0.5.0](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.0) tested on Windows and compatible with [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1); [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1) tested on macOS) exposes your local project folders as MCP tools (reading files, searching code, running shell commands) so web chats like Gemini and Google AI Studio can work directly with your local codebase.

The connection chain looks like this (the local proxy bridges SSE for the extension to WebCodex's `/mcp` Streamable HTTP endpoint):

```text
Web AI (Gemini / AI Studio) ←→ Browser Extension ←→ Local Proxy (SSE) ←→ WebCodex (Local Projects)
```

**Prerequisites**: Start WebCodex Desktop (or Server) and Runner on your machine, sign in, add the project folder(s) you want the AI to access, and confirm the Runner shows **Connected**. Then pick your OS guide below:

- **[macOS Guide (WEBCODEX_MACOS.en.md)](WEBCODEX_MACOS.en.md)** — two-line setup using the shared cross-platform script with `launchd` headless CLI + Proxy auto-start, plus Desktop, manual, and advanced options.
- **[Windows Guide (WEBCODEX_WINDOWS.en.md)](WEBCODEX_WINDOWS.en.md)** — two-line setup using the shared cross-platform script with headless CLI + Proxy auto-start (saves ~480 MB RAM), plus Desktop, manual, and advanced options.
- **[RTK Output Compression Guide (RTK_GUIDE.en.md)](RTK_GUIDE.en.md)** — 3-step setup for Windows & macOS, sidebar toggle walkthrough, and savings verification (`v0.5.0` / `v0.5.1`, shares stats with Codex CLI).

Once the proxy is running, choose **SSE** in the extension sidebar's connection settings, enter `http://localhost:3006/sse` as **Server URI**, click **Connect**, and verify the WebCodex tools in the **Tools** tab.

### 4. Test and update

- Open the **MCP** menu by the composer, click **Insert** to add MCP Instructions, and send them with a read-only test request (with WebCodex, ask it to list your projects to verify `list_projects`). When the model produces a tool card, click **Run** to test it manually before enabling any automatic execution, insertion, or submission.

> [!TIP]
> **Best experience**: Once your first tool call succeeds, turning on all three auto options (**Auto Execute**, **Auto Insert**, and **Auto Submit**) gives the smoothest end-to-end multi-turn workflow.

- To update:
  - **Prebuilt Release zip**: download the newer `.zip`, extract it over the same folder, click **Reload** for this extension in `chrome://extensions/`, and refresh open chat tabs.
  - **Built from source**: see [Update and rebuild](BUILD_FROM_SOURCE.en.md#update-and-rebuild).
  - If you see `Extension context is invalid`, refresh the chat tab to load the current content script.

## New features and improvements

- **Deep WebCodex integration, RTK output compression & one-click launcher.** Built-in guidance for WebCodex (`v0.5.0` / `v0.5.1`) search, batched range reads, edits, and multiline scripts; an optional **Instructions → Use RTK with WebCodex** sidebar toggle trims verbose CLI output on noisy commands such as search, tests, and builds (see [RTK_GUIDE.en.md](RTK_GUIDE.en.md)); and cross-platform Windows/macOS one-click startup scripts with dedicated setup guides.
- **Support for Google AI Studio Build / Apps.** Added `/app/apps` and `/apps/<id>` workspace support with multi-turn automatic tool loops and collapsible result bubbles in the left chat pane without touching the code editor.
- **Cross-site Custom Instructions persistence & Import/Export.** Custom Instructions are serialized through the background service worker into extension local storage (`chrome.storage.local`), automatically migrating legacy per-site entries once on startup, syncing live across tabs (such as Gemini and AI Studio), and surviving site-data clears or in-place extension reloads; the sidebar **Instructions** card also adds JSON export and `.json`/`.txt`/`.md` import.
- **Full-instructions recovery on Gemini tool errors and bare JSON shorthand blocks.** Covers two independent triggers sharing a once-per-failure-chain automatic recovery budget (never executing bare JSON): (1) trusted classification at the tool-call boundary for unknown-tool, JSON-RPC `-32602`, and Streamable HTTP `400` invalid-parameter failures, automatically attaching full MCP instructions under full automation or showing an inline manual button beneath the failed card; and (2) bare `{"tool", "args"}` shorthand blocks emitted directly by Gemini (independently of any 400 error), immediately showing an inline **Retry in MCP format** button and automatically re-sending full instructions once when full automation is on after a trusted tool-result send.
- **Simplified Chinese & English UI.** Automatically follows your browser language by default and can be switched anytime in Sidebar **Settings** or Options with instant cross-tab sync (tool instructions sent to AI stay in English).
- **Lightweight `Remind` action in the hover menu.** When long chats cause formatting drift, insert a compact reminder chip that merges with your draft instead of re-sending full instructions (and removed the rarely used Tabs button).
- **Leaner Compact tool instructions & local self-correction.** Sends only core tools and required arguments upfront with on-demand discovery for the rest; normalizes prefixed meta-tools, intercepts hallucinated tool names locally with valid alternatives, and blocks meta-tool automation when all tools are disabled.
- **Ready-to-load cross-platform builds & macOS support.** GitHub Actions builds and publishes cross-platform Chrome extension `.zip` packages to GitHub Releases (no source build required), with full macOS `Cmd+Enter` submit support.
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

### v0.2.9 (2026-12-08)

- **Layered 120s MCP tool-call timeouts and targeted MV3 IPC retry to stop slow-call duplicates and false disconnects.** Raised the single tool-call timeout budget to 120s (layered with an 8s post-error health ping, 133s content↔background IPC bridge timeout, and 138s auto-execute settle guard). Content scripts now retry at most once only on `ipc_undelivered` MV3 service-worker wakeup failures—never resending a running slow tool after 30s—and per-call timeouts (`-32001`) or HTTP 400 errors no longer mark the extension disconnected; timeout errors report the tool name and elapsed seconds and remind the model to check status or output before retrying.
- **Prevented literal `<system>` / quoted closing tags from mis-folding and fixed Gemini instructions/reminder bubble rendering.** Literal `<system>` tags in ordinary prompts or inside tool outputs (as well as quoted `</function_result>` tags inside searched code) no longer mis-fold as MCP context cards or truncate results; Gemini pure MCP Instructions and Reminder bubbles now deduplicate hidden screen-reader prefixes (`You said ...` / `你说 ...`), preserve paragraph line breaks, and strip dangling `---` dividers.
- **Locale-agnostic Gemini Send/Stop detection and multiline draft preservation.** Consolidated Gemini control detection and composer scoping into a shared helper that matches Material icon metadata and composer-local slots across locales (including Japanese, French, German, Korean, etc.) while excluding sidebar and dialog icons; multiline Quill drafts now retain line breaks and append inserted chips cleanly after the trailing paragraph.

### v0.2.8 (2026-12-07)

- **Full-instructions recovery on Gemini tool errors (including HTTP 400 / `-32602`) and bare JSON shorthand blocks.** Two independent triggers share a once-per-failure-chain automatic recovery budget (resetting only on genuine tool progress or a new user prompt, and never executing bare JSON): (1) trusted error classification at the tool-call boundary (covering local unknown-tool interceptions, JSON-RPC `-32602`, and Streamable HTTP `400` responses carrying a JSON-RPC `-32602` payload, skipping pointless transport retries), automatically attaching full MCP instructions under full automation or rendering an inline manual button beneath the failed card; and (2) bare `{"tool", "args"}` shorthand blocks emitted directly by Gemini (with or without a prior 400 error), immediately surfacing an inline **Retry in MCP format** button and automatically re-sending full instructions once under full automation after an extension-sent tool result.
- **Fixed Windows WebCodex launcher empty-path task registration and updated OS guides.** Fixed `scripts/webcodex/start-mcp-webcodex.mjs` registering broken `& '' ''` commands for `--install-headless` and `--install-proxy` on Windows by switching to UTF-16LE `-EncodedCommand` with safe literal quoting for spaces, CJK, quotes, `$`, and backticks. All Scheduled Task operations now target root folder `\` explicitly, pre-check for `Running` or `Queued` root tasks before writing config or modifying tasks (`--dry-run` warns and still prints the preview), and keep `--uninstall` exit semantics strict; updated both Windows guides to distinguish Desktop window vs. `WebCodex-user-*` runtime auto-start and document per-mode stopping and broken-task repair steps.

> For earlier releases, see the [full changelog (CHANGELOG.en.md)](CHANGELOG.en.md); for deep customization, see [CUSTOMIZATIONS.en.md](CUSTOMIZATIONS.en.md).

## Known issues

- **Gemini may forget tool-calling rules in long chats.** If Gemini directly emits a bare `{"tool", "args"}` block (with or without a prior 400 error), an inline **Retry in MCP format** button appears immediately (and under full automation after an extension-sent tool result, full MCP instructions are automatically re-sent once); unknown-tool and HTTP 400 (`-32602`) argument errors independently trigger the same one-shot automatic or manual recovery. If the model stops attempting tool calls altogether, try **Remind** (**规则提醒**) from the **MCP** hover menu first, or in very long chats click **Insert** directly to re-send full instructions (~1k+ extra tokens, often cheaper than repeated schema lookups). Always re-send full instructions in a new chat or after changing enabled tools.
- **Tool calls can return HTTP 400 or time out.** On Gemini, structured HTTP 400 (`-32602`) invalid-parameter errors trigger full-instructions recovery (automatically once under full automation, or via an inline manual button). The MCP Instructions also explicitly tell the model to switch from WebCodex's `edit_project_files` to `run_shell` on the same server after the first error, if available. Single synchronous tool calls now wait up to **120 seconds** without 30s IPC resends or false disconnects; if a non-job tool exceeds 120s, the server command may still be running and the returned error explicitly instructs the model to check status or output before retrying.
- **Platform and browser support.** Currently tested and supported on Chrome for Windows 11 (with WebCodex v0.5.0 / v0.5.1) and macOS Apple Silicon (with WebCodex v0.5.1, plus automated macOS CI DOM tests). **Linux and Firefox are not currently supported.**

## License

This project (**MCP SuperAssistant G**) and its additions and modifications on the `custom` branch are licensed under the [GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE), Copyright (c) 2026 `andrewngcanton-gif`.

The upstream baseline is derived from [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant) (commit `30bb204`), whose original MIT License and copyright notice are preserved verbatim in [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT). Thanks to the upstream authors and contributors.

[`main` holds the upstream source snapshot, and `custom` is this project's default branch](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/compare/main...custom).

Bug reports and suggestions are welcome via [GitHub Issues](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/issues). External code pull requests are not currently accepted; see [CONTRIBUTING.md](CONTRIBUTING.md) for details.
