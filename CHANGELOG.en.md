# Changelog

<p align="center">
  <a href="CHANGELOG.md">中文</a> &bull; <strong>English</strong>
</p>

<p align="center">
  <a href="README.md">Back to README</a> &bull; <a href="CUSTOMIZATIONS.en.md">Technical customizations &amp; changelog</a>
</p>

User-facing release history for **MCP SuperAssistant G**.

### v0.3.9 (2027-01-02)

- **Expanded trailing code-fence cleanup while tightening false-positive boundaries.** Building on `v0.3.8`'s standalone last-line handling, the parser now also strips **inline-glued** closing fences (including single-line calls and the final call in a multi-call block, e.g. ```` }``` 방 ````, ```` } ``` 發行 ````) and short suffixes with **common punctuation, dashes, or ellipses** (e.g. ```` ```。 ````, ```` ``` — ````, ```` ``` … ````) so valid calls execute directly. At the same time, the suffix cap is tightened to 12 characters and rejects quotes, brackets, code symbols, cross-newline text, and long thinking monologues so ordinary prose or incomplete calls are never mis-parsed.
- **Automatic retry on Gemini for broken protocol blocks preceded by explanatory text.** When Gemini writes a short normal explanation (e.g. "Let me check that file first") before a malformed tool-call block (such as an unescaped quote in parameters), full automation no longer stalls on the manual button and automatically prompts the model once to resend in valid MCP format (never executing broken calls directly). Ordinary code blocks, prose + bare shorthand JSON, and mixed valid + broken calls stay strictly protected against false triggers.
- **Expanded automated regression coverage for multi-profile configs and recovery flows.** Added unit and headless Chrome DOM tests covering multi-profile MCP server validation, content-script bridge sync and auth error latching, revision-change execution guards, and Gemini streaming recovery / budget boundaries.

### v0.3.8 (2026-12-29)

- **Significantly fewer Gemini auto-execution stalls and dropped calls (#22).** Unified recovery for drifted `{"type":"function_call",...}` blocks, 3-key shorthand JSON, malformed protocol blocks, and invented tool names under active enabled MCP namespaces (never executing malformed calls directly—always guiding the model to resend in valid MCP format). Also fixed missed recovery scans after long >30s thinking phases and re-attaches cached cards in order if the host page re-renders mid-turn without losing in-flight results.
- **Fixed long-script escape glitches, stray closing-fence tokens, View Raw omissions, and light-mode hint contrast.** Bounded framing repair now handles literal LF/CR/TAB and non-standard regex backslash escapes (e.g. `\s`, `\.`) inside closed `parameter` strings, as well as stray short tokens appended to a closing fence after a complete call block, while **View Raw** preserves those raw parameter lines verbatim. Recovery banners now mount outside dark `<code-block>` containers so they stay readable in light mode, and stale shorthand hints auto-clear once cards complete.
- **Fixed Google AI Studio first-turn auto-submit from `?model=...` new-chat URLs.** When a new chat opened with query parameters (such as `/prompts/new_chat?model=...`) transitions to its formal chat URL, pending tool-result chips are migrated cleanly instead of being discarded or stalling before submission.

### v0.3.7 (2026-12-27)

- **Added multi-profile MCP server configuration with Bearer Token and custom HTTP headers.** Manage multiple `Streamable HTTP`, `SSE`, and `WebSocket` server profiles in Extension Settings with Bearer Token support (stripping accidental `Bearer ` prefixes automatically), validated custom HTTP headers, and non-local plaintext HTTP warnings. Credentials stay in extension-isolated storage (IndexedDB) and are never exposed to web pages, while the sidebar gear menu `⚙` switches profiles safely without inline secrets.
- **Added lossless upgrade migration, 401/403 error latching, and profile-switch guards.** Existing users' local MCP settings migrate automatically into an active `Default` profile with zero reconfiguration; `401`/`403` auth errors and missing remote host permissions latch cleanly with one-click **Fix in Settings** links; and in-flight tool calls plus monotonic `activeRevision` checks prevent stale tool execution across profile switches.
- **Expanded InstructionManager import/export DOM regression tests.** Added headless Chrome tests covering file read errors, missing fields, repeated same-file imports, and real Blob export/re-import round-trips.

### v0.3.6 (2026-12-24)

- **Added multi-preset Custom Instructions with one-click switching (#9).** Create, rename, delete, and switch up to 50 saved presets directly in the sidebar with live cross-tab sync, lossless upgrade from existing configs, v1-compatible single-preset export, and full-bundle merge or replace import.
- **Added WebCodex image attachment quota guidance to initial prompts.** Guides the model to keep image inspection within ≤ 4 images per result and ≤ 8 images / 12 MiB per turn (splitting across turns), and to crop/resize > 4 MiB images via `run_shell` first.

### v0.3.5 (2026-12-23)

- **Added automatic MCP image attachments on Gemini and AI Studio.** When an MCP tool returns images, the extension previews thumbnails on the card and attaches them directly to the native composer (with targeted retry and cross-chat isolation, without pasting base64 text). **Limits:** Gemini & AI Studio only; PNG / JPEG / WebP only (verified by file header); ≤ 4 MiB per image, ≤ 4 images per tool result, ≤ 12 MiB per result/batch, and ≤ 8 images per batch (manual uploads are unaffected).
- **Fixed the AI Studio MCP button disappearing alongside third-party extensions such as Gemini Voyager (#19).** Button injection now targets visible AI Studio composers with automatic self-healing relocation, and multi-account `/u/<n>/` URLs are now supported.

### v0.3.4 (2026-12-19)

- **Added dual-architecture compatibility for Gemini's rolled-out React/Lexical capsule UI alongside the legacy Angular/Quill UI (#11).** On rolled-out Gemini pages, the 32px **MCP** button now mounts inline next to the left `+` control, pending chips stack cleanly above the 3-column composer grid, Lexical paste/clear operations verify exact draft preservation without cross-chat leakage or duplicate retries, and user result bubbles fold non-destructively in a React-safe way while preserving late content and mixed prompt order.
- **Added capsule-scoped adaptive reconcile timing and sanitized diagnostics for large multi-chip flushes (#11).** Large multi-chip payloads in Gemini capsule Task mode now receive an adaptive Lexical reconciliation window (450–1800 ms, 15 ms polling) without changing the shared 240 ms default, eliminating false flush failures while keeping failure diagnostics strictly structural with zero user/tool text.

### v0.3.3 (2026-12-16)

- **Fixed multi-line array/object JSON parameters being dropped (#16) and prevented code snippets from misfiring.** When a model pretty-prints structured parameters such as `items` across multiple lines (with or without a trailing comma), the extension now preserves native arrays/objects across all supported sites and keeps them intact in **View Raw** instead of dropping the field and hitting `missing required field` errors. At the same time, JSON arrays and JS/TS code blocks that quote or wrap `function_call_start` examples are strictly rejected so code snippets never render or auto-run as live tool cards.
- **Added Gemini self-healing for drifted `{"type": "function_call"}` blocks (including missing prefixes, missing `function_call_end`, and multi-block replies).** When Gemini emits pseudo-JSONL `function_call` + `parameter` blocks instead of `function_call_start`, drops a unique enabled server prefix (such as `read_files` / `run_shell`), or outputs multiple drifted blocks in one reply, the extension never executes the malformed JSON and instead offers a single inline retry hint (or automatically re-sends full MCP instructions once under full automation).

### v0.3.2 (2026-12-15)

- **No more freezing at "Run" on `google:search` or invented tool names.** On AI Studio (Playground & Build/Apps) and Gemini, unknown tool calls now fail fast locally with zero proxy calls, steer built-in search (such as `google:search`) back to the page's native search without resending full MCP instructions on Gemini, and cap automatic retries at 2 rounds per task to prevent loops; clicking **Run** manually still returns once across all three surfaces (including semi-auto mode), while disabled tools and `browser_*` stay strictly blocked. Large paginated MCP servers also load all pages before updating the catalog, and background refreshes no longer interrupt running calls.
- **No more fake spinning `unknown` cards on plain JSON or cut-off streams.** Ordinary JSON snippets and drifted `{"type": "tool_call"}` blocks no longer render as stuck `unknown` loading cards; if a real MCP stream is cut off mid-way, it enters a clean stopped state with a **Raw** toggle button and never executes.
- **Fixed Gemini Task-mode stalls on `{"tool": ..., "arguments": ...}` and other drifted shorthand blocks.** Gemini format recovery now recognizes `arguments` / `params` / `parameters`, `{name, arguments}`, and `tool_call` drift variants alongside Gemini Task-mode thinking headers and completion footers, recovering automatically instead of freezing with no Run button (while still never executing raw JSON directly).

### v0.3.1 (2026-12-11)

- **Fixed overly aggressive Compact deferral for ordinary MCP servers (#13).** Ordinary MCP tools are now listed directly with required parameter signatures whenever the projected core total is 25 or fewer, preventing write, edit, and search tools from being hidden behind extra `tool_lookup` rounds; above 25, slots are distributed across servers by round-robin while prioritizing diverse operation types.
- **Added Compact visibility counts and badges in the Tools panel.** In Compact mode, the Tools panel shows direct versus deferred tool counts and marks enabled deferred tools with a `Deferred` badge, clarifying that deferred tools stay enabled and load schemas on demand.
- **Improved WebCodex prompt guidance and namespace isolation.** Clarified Windows default PowerShell single-quoted here-string usage (with a column-0 closing delimiter), added dynamic `timeout_secs` guidance when `run_shell` defaults to 60s or less, and tightened unqualified-server matching and explicit `webcodex` namespace isolation so ordinary MCP servers are not misclassified for WebCodex or RTK rules.
- **Clarified length-trimmed core tool notices in mid-chat reminders.** When `Remind` omits core tool names to fit its character budget, it now notes that those tools remain in the initial prompt rather than labeling them as deferred `tool_lookup` tools.

### v0.3.0 (2026-12-10)

- **Added Ubuntu / Linux Chrome support and dual-OS release verification.** The prebuilt `.zip` now supports Windows, macOS, and Linux Chrome. Added a Linux extension verification harness (`pnpm test:linux-extension`) that unpacks and loads the release `.zip` in real Linux Chrome against a local SSE MCP server to verify connection and tool calls. GitHub Actions now includes an `ubuntu-24.04` verification job (build, type-check, unit tests, headless Chrome DOM tests, and packaged `.zip` end-to-end verification), and publishing a GitHub Release requires both macOS and Ubuntu verification to pass.
- **Added a standalone Linux WebCodex launcher and bilingual setup guides.** Added `scripts/webcodex/start-mcp-webcodex-linux.mjs` (kept separate from the shared Windows/macOS `start-mcp-webcodex.mjs`), supporting XDG config discovery, `lsof` / `ss -ltnp` port detection, and `systemd --user` headless auto-start (reinstalls run `daemon-reload`, `enable`, and `restart`, and unit `PATH` includes `~/.local/bin` for tools such as RTK). Added [WEBCODEX_LINUX.en.md](WEBCODEX_LINUX.en.md) and [WEBCODEX_LINUX.md](WEBCODEX_LINUX.md), clearly noting that WebCodex `v0.5.1` currently distributes an official Linux runtime archive without an official Linux Desktop installer.
- **Improved Linux headless Chrome compatibility for DOM tests.** `scripts/dom-tests/run.mjs` automatically appends required Linux sandbox flags in CI or when `CHROME_NO_SANDBOX=1` is set, and reports Chrome stderr diagnostics if the browser exits before posting a test report.

### v0.2.9 (2026-12-08)

- **Layered 120s MCP tool-call timeouts and targeted MV3 IPC retry to stop slow-call duplicates and false disconnects.** Raised the single tool-call timeout budget to 120s (layered with an 8s post-error health ping, 133s content↔background IPC bridge timeout, and 138s auto-execute settle guard). Content scripts now retry at most once only on `ipc_undelivered` MV3 service-worker wakeup failures—never resending a running slow tool after 30s—and per-call timeouts (`-32001`) or HTTP 400 errors no longer mark the extension disconnected; timeout errors report the tool name and elapsed seconds and remind the model to check status or output before retrying.
- **Prevented literal `<system>` / quoted closing tags from mis-folding and fixed Gemini instructions/reminder bubble rendering.** Literal `<system>` tags in ordinary prompts or inside tool outputs (as well as quoted `</function_result>` tags inside searched code) no longer mis-fold as MCP context cards or truncate results; Gemini pure MCP Instructions and Reminder bubbles now deduplicate hidden screen-reader prefixes (`You said ...` / `你说 ...`), preserve paragraph line breaks, and strip dangling `---` dividers.
- **Locale-agnostic Gemini Send/Stop detection and multiline draft preservation.** Consolidated Gemini control detection and composer scoping into a shared helper that matches Material icon metadata and composer-local slots across locales (including Japanese, French, German, Korean, etc.) while excluding sidebar and dialog icons; multiline Quill drafts now retain line breaks and append inserted chips cleanly after the trailing paragraph.

### v0.2.8 (2026-12-07)

- **Full-instructions recovery on Gemini tool errors (including HTTP 400 / `-32602`) and bare JSON shorthand blocks.** Two independent triggers share a once-per-failure-chain automatic recovery budget (resetting only on genuine tool progress or a new user prompt, and never executing bare JSON): (1) trusted error classification at the tool-call boundary (covering local unknown-tool interceptions, JSON-RPC `-32602`, and Streamable HTTP `400` responses carrying a JSON-RPC `-32602` payload, skipping pointless transport retries), automatically attaching full MCP instructions under full automation or rendering an inline manual button beneath the failed card; and (2) bare `{"tool", "args"}` shorthand blocks emitted directly by Gemini (with or without a prior 400 error), immediately surfacing an inline **Retry in MCP format** button and automatically re-sending full instructions once under full automation after an extension-sent tool result.
- **Fixed Windows WebCodex launcher empty-path task registration and updated OS guides.** Fixed `scripts/webcodex/start-mcp-webcodex.mjs` registering broken `& '' ''` commands for `--install-headless` and `--install-proxy` on Windows by switching to UTF-16LE `-EncodedCommand` with safe literal quoting for spaces, CJK, quotes, `$`, and backticks. All Scheduled Task operations now target root folder `\` explicitly, pre-check for `Running` or `Queued` root tasks before writing config or modifying tasks (`--dry-run` warns and still prints the preview), and keep `--uninstall` exit semantics strict; updated both Windows guides to distinguish Desktop window vs. `WebCodex-user-*` runtime auto-start and document per-mode stopping and broken-task repair steps.

### v0.2.7 (2026-12-04)

- **Custom Instructions now persist in extension local storage across sites and reloads.** `customInstructions` and its enabled flag are now serialized through the background service worker into `chrome.storage.local` (`mcp_custom_instructions`), automatically migrating legacy page `localStorage` entries once on startup, cleaning up old page copies, and syncing live across open tabs (such as Gemini and AI Studio).
- **Added Custom Instructions Import / Export.** The sidebar **Instructions** card now includes **Import** and **Export** buttons to save a versioned JSON backup and import `.json`, `.txt`, or `.md` files even while Custom Instructions are disabled, with upfront file-size/format validation that preserves existing content on error.

### v0.2.6 (2026-12-03)

- **Open-source compliance and upstream cleanup.** The package now bundles the GPL-3.0 license, the upstream MIT notice, and the copyright and full license texts of every bundled runtime dependency, with a new **About & Open-Source Notices** card on the Options page. Upstream cover images were removed, the uninstall page URL is actively cleared, and the Google Analytics host permission is requested only when GA keys are configured at build time.

### v0.2.5 (2026-12-02)

- **Gemini repeated calls across turns and identical follow-ups no longer stall at "Run".** Reusing the same command and `call_id` across turns, sending repeated prompts (such as "Continue"), clicking **Redo**, or mounting a tool card before its user bubble all auto-execute and return the new round's result once while continuing to block historical replays and remounted old cards.
- **AI Studio Playground tool cards no longer occasionally stall at "Run".** When a tool card renders before its user-turn text finishes mounting, the extension resumes and executes it once after turn confirmation, and avoids running twice if you clicked **Run** manually while waiting.
- **Fixed duplicated Gemini expanded results and lingering abrupt-stream banners.** Expanding a Gemini history or newly sent **Tool result** card no longer shows the same output twice, and the orange `Stream ended abruptly` banner automatically clears once a paused long-command stream recovers and closes.

### v0.2.4 (2026-12-01)

- **Clearer cards on dark backgrounds.** Function-call, result, and system-prompt cards now follow the actual background lightness of their container instead of guessing from page-wide classes, fixing low-contrast text on dark surfaces such as Gemini custom themes.
- **More reliable meta-tool handling, manual Run, and Disable All.** Prefixed meta-tool calls (such as `webcodex.tool_lookup`) now work reliably; clicking **Run** manually while auto-execute is queued cancels the pending timer so it never runs twice; disabling all tools also blocks meta-tool auto-execution and auto-delivery.
- **Safer WebCodex and RTK prompts.** Both initial instructions and mid-chat reminders now prefer `run_script` for longer or quote-heavy scripts, distinguish Bash vs. Windows default PowerShell multiline syntax for `run_shell`, keep same-call edit verification, and avoid wrapping slow builds like `pnpm build` in RTK.

### v0.2.3 (2026-11-30)

- **Reliable multi-tool batching without premature auto-submit.** Fixed multi-call turns submitting after the first result and stranding slower sibling results in the composer; auto-submit now waits across model generation, auto-execute scheduling delays, chip expansion, and long-running (>60s) active tools before sending a single combined reply whose **Tool result** card expands to show every output in order.
- **Accurate session-switch cancellation vs. first-turn ID assignment.** Switching to another chat (including in-page `A → B → A` round trips and AI Studio Playground ↔ Apps transitions) while a tool is running or queued immediately cancels delivery and prunes stale result chips so results never leak across conversations, while preserving normal delivery when a new chat receives its formal ID or when you merely toggle the sidebar or open a row menu.
- **End-to-end draft protection while results are pending.** Editing a draft in the composer—whether while waiting for `Stop` to clear, during the 300ms chip-flush settle window, or across first-turn formal ID assignment—immediately aborts automatic submission and holds the composer for manual send.

### v0.2.2 (2026-11-28)

- **Added local pre-flight guard and self-correction for unknown tool names.** When a model hallucinates or calls a tool name missing from the live catalog, the extension immediately returns the available tool list and steers it to a valid tool locally—preserving the error verbatim instead of showing connection-lost or timeout messages, and keeping multi-turn automation running without asking to refresh the tool list.
- **Expanded initial WebCodex guidance for code search and file reading.** Added usage rules for `search_project_texts` argument placement and batched `read_files` range reads (generated only for tools actually enabled), reducing first-turn validation errors, redundant reads, and token usage.
- **Added a unified cross-platform WebCodex launcher and streamlined OS guides.** Introduced a shared Node launcher for Windows and macOS covering config discovery, local proxy startup, and optional headless auto-start at login, while simplifying both [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md) and [WEBCODEX_MACOS.en.md](WEBCODEX_MACOS.en.md).

### v0.2.1 (2026-11-28)

- **Full WebCodex `v0.5.1` compatibility and upgraded cross-platform RTK compression rules.** Both Windows and macOS now work seamlessly with WebCodex `v0.5.0` and `v0.5.1`; the RTK toggle prefers `run_shell` (falling back to `run_process` only when `run_shell` is disabled), steers models toward cross-platform `rtk find`, `rtk rg`, and `rtk test`/`rtk err` wrappers for custom scripts while avoiding Windows `rtk tree`/`ls`/`grep` pitfalls and strictly forbidding wrapping file edits or scripts.
- **Reduced redundant Turn-1 tool calls.** Removed the forced `work_on_project` detour before `run_shell` and tightened Compact `DISCOVERY` guidance so cautious models use inline core signatures directly instead of calling `get_tool_schema`.
- **Expanded prebuilt install, Windows `v0.5.1`, and RTK documentation.** Made GitHub Releases prebuilt `.zip` the primary install path (clarifying there is no `dist/` subfolder) with a dedicated [BUILD_FROM_SOURCE.en.md](BUILD_FROM_SOURCE.en.md) guide, added [RTK_GUIDE.en.md](RTK_GUIDE.en.md), updated the Windows setup script to auto-read `desktop-state.json`, and added the three-auto-toggles tip plus macOS Homebrew `~/.zshenv` `PATH` guidance.

### v0.2.0 (2026-11-27)

- **Added macOS `Cmd+Enter` submit and turn-gate support.** Updated chip input, AI Studio turn provenance gates, and AI Studio Build / Apps auto-submit key dispatch to accept `Cmd+Enter` on macOS while keeping Windows `Ctrl+Enter` and plain `Enter` behavior unchanged; verified live on macOS M1 Chrome with WebCodex `v0.5.1`.
- **Added macOS CI verification and automated GitHub Release zip packaging.** Upgraded CI baseline to Node 22 LTS (`>=22.13.0`) with a `macos-latest` workflow running clean build, type-check, unit tests, and DOM integration tests, automatically publishing the Chrome extension `.zip` to GitHub Releases on version tags.
- **Split WebCodex setup into dedicated OS-specific guides.** Kept the shared overview in the main README and moved setup details to [WEBCODEX_MACOS.en.md](WEBCODEX_MACOS.en.md) (`v0.5.1`, including a top-level one-click launcher script) and [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md) (`v0.5.0`).

### v0.1.9 (2026-11-27)

- **Fixed `Remind` messages merged with a user prompt collapsing as an unexpandable empty "Tool result" on Gemini and AI Studio.** Your own prompt now stays visible above the fold while the collapsible card displays as **MCP Reminder** and expands cleanly; tool-result detection now requires a full paired `<function_result>...</function_result>` block so prose mentioning the tag is not collapsed.
- **Fixed AI Studio Build / Apps landing MCP button placement and workspace result collapsing.** Placed the MCP button inline next to the `+` menu inside `.actions-container` on `/app/apps`, and added collapsing support for user tool-result and reminder bubbles in `/apps/<id>`.
- **Reinforced `python -c` guidance in Gemini's `Remind` snippet.** Long-chat reminders on Gemini now also steer `run_shell` edits toward short `python -c` scripts while staying under the 750-char budget.

### v0.1.8 (2026-11-27)

- **Fixed trailing cards in multi-call tool blocks freezing on a spinner and never executing.** When the first call in a multi-call JSONL block finishes before subsequent calls finish streaming, later cards are no longer skipped on their closing chunk—they finish rendering, auto-execute, and return with the batch instead of holding auto-submit for up to 60 seconds or dropping results.
- **Preserved structured MCP 400 / JSON-RPC error details and schemas.** Validation errors whose returned `Expected input_schema` mentions words like `timeout_secs` or `connection` are no longer overwritten as generic timeout or connection-lost messages, allowing models to self-correct immediately.
- **Surfaced required keys inside object and object-array parameters, plus Gemini `python -c` shell guidance.** Compact core signatures now display required inner keys (such as `queries: {pattern}[]` and `items: {path}[]`) to prevent first-turn argument guesswork, and Gemini's compact prompt steers complex shell tasks toward `python -c` to avoid PowerShell `$` and pipe escaping corruption.

### v0.1.7 (2026-11-27)

- **Fixed Gemini's input cursor shifting or disappearing after inserting multiple tool results.** Switched the chip bar to a single-row horizontally scrollable strip and mounted it in the vertical composer wrapper above Gemini's `.text-input-field` so inserting 3+ tool results no longer crowds or hides the editor cursor.
- **Prevented 400 invalid-argument errors on `work_on_project` first calls.** Surfaced conditional required-parameter selectors (such as `project | client_id+path | session_id` and `oneOf`/`anyOf` schemas) in compact tool signatures so models do not omit the project source.

### v0.1.6 (2026-11-27)

- **Added multi-language UI support, starting with Simplified Chinese and English.** Follows your browser language automatically by default, and can be switched live at any time from Sidebar **Settings** or the extension Options page with instant cross-tab sync; tool instructions sent to AI stay in English.
- **Polished Chinese typography, card layout, and action tooltips.** Covers the sidebar, hover popover, tab picker, tool cards, input chips, and options/permission pages, adds explicit CJK font fallbacks for `<select>` controls, and refines the RTK card layout and instruction button tooltips.

### v0.1.5 (2026-11-27)

- **Added support for Google AI Studio Build / Apps (`/app/apps` and `/apps/<id>`).** Works with both the initial prompt box and the left-side assistant chat pane after an app is created, supporting **Insert / Remind** chip merging, `Ctrl+Enter` or Send button submission, and multi-turn automatic tool execution, insertion, and submission without touching the right-side code editor.
- **Added historical-replay and mid-generation guards for AI Studio Build / Apps.** Reloading or switching to an existing app no longer auto-runs or auto-submits older tool cards (manual **Run** still works); auto-submit waits for generation to finish before sending and honors cross-app navigation and tool enablement toggles.

### v0.1.4 (2026-11-26)

- **Core tools include required parameters upfront to skip extra lookup rounds.** Frequently used tools now show brief required-parameter hints in the initial prompt, so the model can call common tools directly on the first turn instead of doing an extra schema lookup first.
- **Fewer file-edit retries caused by broken escapes in shell commands.** Guides the model toward quoted script blocks and literal text replacement, and fixes parser fallback unescaping so regex and newline escapes are no longer mangled.
- **Fixed Gemini replaying old tool calls when reloading existing chats.** Refreshing or reopening a Gemini chat no longer auto-runs or auto-submits earlier finished or failed tool cards, while manual **Run** clicks still work.

### v0.1.3 (2026-11-26)

- **Much shorter tool instructions and parameter lookups to save tokens.** The initial instructions now highlight only the most-used core tools while keeping the rest discoverable on demand; returned tool details drop redundant and internal fields, disabled tools are no longer exposed to the model, and an outdated conflicting Gemini example was removed.
- **Added a lightweight Remind button to the hover menu and removed Tabs.** In long chats where the model starts forgetting how to call tools, click **Remind** to insert a brief rule reminder instead of re-sending the full instructions.

### v0.1.2 (2026-11-26)

- **Fixed Gemini tool results occasionally stalling in the input box without auto-sending.** When Gemini is still finishing its reply, auto-submit now waits briefly for generation to end instead of aborting immediately, and no longer aborts on editor whitespace formatting.
- **Fixed interrupted tool cards spinning indefinitely.** When a model response is cut off mid-tool-call, the card now stops spinning and shows that the stream was interrupted.

### v0.1.1 (2026-11-25)

- **Fixed AI Studio `Ctrl+Enter` omitting MCP Instructions.** Both clicking **Run** and pressing `Ctrl+Enter` now send pending instructions together with your message, while plain `Enter` stays a newline in default `Ctrl+Enter` mode.
- **Fixed first-turn AI Studio tool cards stalling at manual `Run` in new chats.** Repeating a prompt in a new chat is no longer blocked by an earlier new chat's history.
- **Fixed AI Studio tool results stalling after expansion and long thinking phases breaking auto-execution.** Tool execution and automatic result submission now continue smoothly even after long model thinking or the initial new-chat URL redirect.
