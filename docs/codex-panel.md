# Codex 实时面板 · Codex live panel

在 Gemini 网页打开 MCP SuperAssistant G 侧栏，选择 **Codex**。从线程树选择主线程或子代理，即可查看它收到的任务、公开的进度摘要、命令、工具结果和答复。向上滚动可停在原处，点击「回到最新」继续跟随。支持追加指令的活动线程会显示输入框。

![示例任务的主线程与子代理](codex-panel.png)

## 本地预览 / Preview

在仓库根目录运行 `node scripts/codex-panel-demo.mjs`，打开终端打印的本机地址。点「链接检查」可以看到子代理的对话，再点「主线程」可查看汇总。演示使用固定的虚构数据，按 Ctrl+C 结束。

Run `node scripts/codex-panel-demo.mjs` and open the printed URL to try the panel with a fictional, read-only job. The demo uses a free loopback port and runs independently of Gemini and Codex.

## 连接自己的 Codex / Connect a local bridge

查看真实任务需要一个兼容的本机 Codex 桥接服务。扩展内的面板读取 `http://127.0.0.1:3008/codex/jobs`。这个地址提供 JSON 任务快照，MCP 工具连接另由扩展的服务器设置管理。如果面板显示离线，先在同一台电脑上确认该地址能返回含 `jobs` 数组的 JSON。只运行 Codex CLI 或通用 MCP SSE 服务还需要接入下面的面板接口。

The **Codex** tab appears in the sidebar on `https://gemini.google.com`. To view real activity, connect a local Codex bridge implementing the following HTTP interface on port `3008`. The tab polls while open. It can display the bridge's public event summaries, commands and replies. A finished thread remains readable. Steering requires a live turn and bridge support.

| Method and path | Request and response |
| --- | --- |
| `GET /codex/jobs` | Return `{ "jobs": [...] }`, newest job first. An empty array means connected and idle. |
| `GET /codex/models` | Return `{ "models": [{ "model": "example", "efforts": ["low", "high"], "default_effort": "low" }], "defaults": { "model": "example", "reasoning_effort": "low" }, "next": {} }` to enable next-job settings. |
| `POST /codex/next` | Accept `{ "model": "...", "reasoning_effort": "..." }`. Return the saved selection in `next`. Empty strings clear overrides. |
| `POST /codex/jobs/{job}/threads/{thread}/steer` | Accept `{ "request_id": "...", "turn_id": "...", "text": "..." }`. On success return `ok: true` and the matching `request_id`, `thread_id` and `turn_id`. Repeated request IDs should be idempotent. |

Each job identifies its `job_id` and `root_thread_id`. Threads carry `thread_id`, optional `parent_id`, `status` and an ordered `timeline`. Each item has a stable `id`, `kind`, `text` and optionally `detail`, `status` and `at` (Unix seconds). An active thread can advertise `active_turn_id` and `direct_input`. The demo script contains a complete two-thread response.

Serve this API on loopback. The bridge should validate the caller's host and origin, allow only the intended extension origin for browser requests, and verify the active turn before accepting input. The standalone demo serves same-origin requests on its own port. This contribution includes the panel client and the demo.
