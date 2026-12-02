# MCP SuperAssistant G

<p align="center">
  <img src="chrome-extension/public/superassistant-banner.svg" alt="MCP SuperAssistant G banner" width="640">
</p>

<p align="center">
  <a href="README.md">中文</a> &bull; <strong>English</strong>
</p>

**MCP SuperAssistant G** is a community-enhanced Chrome extension (based on [MCP SuperAssistant v0.7.3](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3)) that **turns Gemini Web and Google AI Studio into an AI coding agent for local project development**—by connecting local MCP servers (such as WebCodex), web chats can read and edit local files, run builds and tests, and automatically feed multi-step tool results back into the conversation for a full agent loop.

Compared to upstream, it fixes multi-tool batching, stalled auto-submit, and historical replay issues, shrinks tool instructions to save tokens, and adds out-of-the-box support for WebCodex and RTK output compression. Download a prebuilt bundle from [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) to load directly in Chrome Developer mode, or build from source.

The upstream baseline is commit `30bb204`. [`main` holds the upstream source snapshot, and `custom` is this project's default branch](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/compare/main...custom).

This project supports and acknowledges the LINUX DO community. Thank you for giving developers a place to share their work and learn from one another. [LINUX DO](https://linux.do/)

## Contents

- [Changelog](#changelog)
- [Bug fixes](#bug-fixes)
- [New features and improvements](#new-features-and-improvements)
- [Install in Chrome](#install-in-chrome)
  - [1. Download the prebuilt extension (recommended)](#1-download-the-prebuilt-extension-recommended)
  - [2. Load the unpacked extension](#2-load-the-unpacked-extension)
  - [3. Connect an MCP server](#3-connect-an-mcp-server)
    - [Connect WebCodex](#connect-webcodex)
  - [4. Test and update](#4-test-and-update)
- [Known issues](#known-issues)
- [License](#license)

## Changelog

### v0.2.5 (2026-12-02)

- **Gemini repeated calls across turns and identical follow-ups no longer stall at "Run".** Reusing the same command and `call_id` across turns, sending repeated prompts (such as "Continue"), clicking **Redo**, or mounting a tool card before its user bubble all auto-execute and return the new round's result once while continuing to block historical replays and remounted old cards.
- **AI Studio Playground tool cards no longer occasionally stall at "Run".** When a tool card renders before its user-turn text finishes mounting, the extension resumes and executes it once after turn confirmation, and avoids running twice if you clicked **Run** manually while waiting.
- **Fixed duplicated Gemini expanded results and lingering abrupt-stream banners.** Expanding a Gemini history or newly sent **Tool result** card no longer shows the same output twice, and the orange `Stream ended abruptly` banner automatically clears once a paused long-command stream recovers and closes.

> For earlier releases, see the [full changelog (CHANGELOG.en.md)](CHANGELOG.en.md).

## Bug fixes

- **Auto-execution no longer stalls at "Run" or triggers twice.** Fixed Gemini stalling at "Run" when reusing identical commands/`call_id`s across turns, sending repeated prompts (such as "Continue"), clicking **Redo**, or mounting cards before user bubbles—plus AI Studio stalls on first new-chat turns, long thinking phases, or late user-turn text; clicking **Run** manually while waiting no longer executes a second time.
- **Reliable multi-tool batching and auto-submit without premature sends or missed calls.** Concurrent calls in a single reply no longer freeze on a spinner or split prematurely; auto-submit waits for every active tool in the batch (including slow >60s calls) and waits for model generation to finish before sending one combined reply, with the duplicate Auto Submit delay removed.
- **Historical replay protection, cross-chat isolation, and draft safety.** Reloading or reopening historical Gemini / AI Studio chats never auto-runs old cards (manual **Run** still works); switching conversations while tools run or await delivery immediately cancels stale results so nothing leaks across chats; editing the composer draft aborts auto-submit; and legitimate first-turn formal ID assignments or sidebar toggles preserve delivery.
- **Manual instruction merging, submit shortcuts, and composer layout fixes.** Native Gemini Send/`Enter` and AI Studio `Ctrl+Enter` (plus macOS `Cmd+Enter`) now merge pending MCP Instructions while keeping plain `Enter` as a newline in default mode; Gemini's result chip strip no longer crushes the editor cursor; and the sidebar hides cleanly on Gemini `/usage` pages.
- **Accurate error handling, stream banners, and card contrast.** Structured server 400 validation schemas are preserved verbatim instead of showing false timeouts or disconnects, and parser unescaping preserves regex/newline escapes; interrupted calls clear their spinner and auto-clear the orange abrupt-stream warning once recovered; and Gemini expanded results no longer duplicate text, **Remind** cards no longer collapse as empty "Tool result" blocks, and dark surfaces keep readable contrast.

## New features and improvements

- Open **Codex** in Gemini's MCP sidebar to follow a local job, switch between its agents, and send a follow-up to a running thread. [Setup and demo](docs/codex-panel.md)

- **Deep WebCodex integration, RTK output compression & one-click launcher.** Built-in guidance for WebCodex (`v0.5.0` / `v0.5.1`) search, batched range reads, edits, and multiline scripts; an optional **Instructions → Use RTK with WebCodex** sidebar toggle compresses verbose CLI output (**77%–97%** token savings measured—see [RTK_GUIDE.en.md](RTK_GUIDE.en.md)); and cross-platform Windows/macOS one-click startup scripts with dedicated setup guides.
- **Support for Google AI Studio Build / Apps.** Added `/app/apps` and `/apps/<id>` workspace support with multi-turn automatic tool loops and collapsible result bubbles in the left chat pane without touching the code editor.
- **Simplified Chinese & English UI.** Automatically follows your browser language by default and can be switched anytime in Sidebar **Settings** or Options with instant cross-tab sync (tool instructions sent to AI stay in English).
- **Lightweight `Remind` action in the hover menu.** When long chats cause formatting drift, insert a compact reminder chip that merges with your draft instead of re-sending full instructions (and removed the rarely used Tabs button).
- **Leaner Compact tool instructions & local self-correction.** Sends only core tools and required arguments upfront with on-demand discovery for the rest; normalizes prefixed meta-tools, intercepts hallucinated tool names locally with valid alternatives, and blocks meta-tool automation when all tools are disabled.
- **Ready-to-load cross-platform builds & macOS support.** GitHub Actions builds and publishes cross-platform Chrome extension `.zip` packages to GitHub Releases (no source build required), with full macOS `Cmd+Enter` submit support.
- **Opt-in CrewDispatch proxy setup & refreshed icons/banner.** CrewDispatch defaults to off and can be enabled via the config generator when needed ([CrewDispatch setup](CUSTOMIZATIONS.en.md#crewdispatch-opt-in-proxy-configuration)), alongside updated MCP icons and a clean sidebar banner without external links.

## Install in Chrome

### 1. Download the prebuilt extension (recommended)

1. Download the latest **`mcp-superassistant-g-vX.Y.Z-chrome.zip`** from [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) (cross-platform bundle shared across Windows, macOS, and Linux Chrome).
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

## Known issues

- **Gemini may drift from tool-calling rules in long conversations.** If it stops following the calling format, open the **MCP** hover menu next to the composer and click **Remind** (or **规则提醒** in Simplified Chinese) to insert a lightweight rule reminder. Because the full tool list and parameter descriptions sent earlier are already in the conversation history, the model only needs a brief format nudge rather than re-sending the entire MCP Instructions via **Insert** or **Attach**, which saves significant tokens—re-send the full instructions only in a new chat or after changing enabled tools.
- **Gemini may occasionally clear its thinking/progress indicator and stop with a blank reply.** In long sessions or high-reasoning modes, a turn after receiving tool results can occasionally roll back or end empty, pausing the tool chain. Usually **no page refresh is needed**—just send a short message such as `continue` or `?` in the same chat to resume (the previous tool result is already in the conversation context). If it stopped near a file write or Git command, ask the model to verify the current workspace state before continuing; only refresh the tab if the page itself becomes unresponsive.
- **Tool calls can return HTTP 400 or time out.** The model can sometimes recover by switching tools. The MCP Instructions explicitly tell the model to switch from WebCodex's `edit_project_files` to `run_shell` on the same server after the first error, if available. Recovery from other tool errors or timeouts depends on the model and the error. If a file edit times out, check whether the file changed before retrying.
- **Tested environment.** This extension has been tested in Chrome on Windows 11 (with WebCodex v0.5.0) and on macOS Apple Silicon (M1, with WebCodex v0.5.1, plus automated macOS CI DOM tests).

## License

This project (**MCP SuperAssistant G**) and its additions and modifications on the `custom` branch are licensed under the [GNU General Public License v3.0 or later (GPL-3.0-or-later)](LICENSE), Copyright (c) 2026 `andrewngcanton-gif`.

The upstream baseline is derived from [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant) (commit `30bb204`), whose original MIT License and copyright notice are preserved verbatim in [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT). Thanks to the upstream authors and contributors.
