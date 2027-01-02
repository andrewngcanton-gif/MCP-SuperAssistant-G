# 扩展测试指南

## 构建与加载

从干净检出开始时，先安装锁定依赖并构建工作区包，再运行类型检查和测试。Windows 上请用 Git Bash，或先将 Git Bash 加入 `PATH`。

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm type-check
pnpm test:unit
pnpm test:dom
# Linux 下校验打包后的 Chrome 扩展 .zip（CI 或无沙箱环境附加 CHROME_NO_SANDBOX=1）
pnpm test:linux-extension -- --zip <extension.zip> --chrome <chrome-binary>
```

本次补齐用例的定向入口（同样先构建工作区依赖）：

```bash
node scripts/dom-tests/run.mjs available-tools.test.tsx instruction-manager.test.tsx hybrid-closed-loop.test.ts
node --test scripts/webcodex/start-mcp-webcodex.windows.test.mjs
pnpm dlx tsx --test scripts/hybrid-tools/hybrid-tools.test.ts
```

在 Chrome 开发者模式加载或重新加载本次构建的 `dist`，再刷新测试标签页。用测试会话和测试项目验证。确认侧栏已连接、所需工具已启用，并在测试页面分别打开 **Auto Execute**、**Auto Insert** 和 **Auto Submit**。设置和加载步骤见 [安装指南](../README.zh-CN.md#在-chrome-中安装)。

## AI Studio 回归用例

| 场景 | 操作 | 通过标准 |
| --- | --- | --- |
| 历史对话 | 打开已有工具卡片的历史会话，滚动使卡片重新渲染。 | 历史卡片自动执行、自动插入、自动发送均为 0 次。卡片仍可展开，**Run** 仍可手动使用。 |
| 连续两轮工具调用 | 在测试会话发送 MCP Instructions，让模型先用 `list_projects` 列出项目，再用结果中的项目 ID 调用 `work_on_project`。 | 两张工具卡各执行一次，每次结果各回传一次。第一条结果发回后，第二张卡能自行执行。 |
| 回传消息渲染顺序 | 在 DOM 集成测试里分别让第一条结果在轮次校验前和轮次校验后折叠成 **Tool result** 卡片，再处理下一轮模型工具卡。 | 两种顺序下，第二次调用均执行并回传一次。 |
| 取消待发送 | 让结果已插入但还在等待发送，分别编辑草稿、折叠/展开网页左侧导航栏、切换会话（含 `A → B → A` 往返或跨页进入 Apps）或关闭自动化。 | 编辑草稿、切会话或关闭自动化时原待发送结果停止，不会发到另一个会话或留下芯片；仅折叠/展开网页左侧导航栏且留在原会话时，仍正常回传 1 次。 |
| `Run` 与 `Ctrl+Enter` 合并发送 | 在 AI Studio 点 **Insert** 放入 MCP Instructions 并输入任务，分别用鼠标点击 **Run** 和按 `Ctrl+Enter` 发送；在默认 `ctrl-enter-submits` 模式下按普通 `Enter`。 | **Run** 和 `Ctrl+Enter` 都会合并待发指令与草稿并发送一次；默认模式下普通 `Enter` 保持换行，不误触发发送。 |
| 新对话共享路由与首轮迁移 | 在 `/prompts/new_chat` 保留旧 `get_tool_schema` 历史记录再开新对话提问；触发首轮模型思考超过 15 秒，以及在 `autoInsert` 与 `autoSubmit` 之间发生 `/prompts/new_chat` → `/prompts/<id>` 迁移。 | 首轮 `get_tool_schema` 不被旧 `new_chat` 历史拦截；长思考不超时；URL 迁移后结果仍自动发送一次，切到无关会话则立即取消。 |
| Build / Apps 首轮迁移与本轮气泡识别 | 在 `/app/apps` 发起带工具的提问并迁移至 `/apps/<id>`，工作区渲染本轮提示气泡（含 `<br>` 换行或字面 `<system>`）；分别对照历史提示气泡（含互为前缀文本）与切到另一 App / Playground。 | 本轮气泡不阻塞首轮回传（1 次）；历史工作区与跨模式/跨 App 切换发送 0 次且不污染历史或芯片。 |

集成测试从工具完成事件和适配器发送路径驱动流程，使用实际结果渲染器与轮次校验。可用固定结果替代工具后端。记录执行、插入、发送次数，确认实际写入了哪条消息。新增回归用例时，先在修复前的代码上确认它能捕获对应故障。

## Gemini 回归与冒烟测试

改动共享自动化代码或 Gemini 适配器时，在 Gemini 执行以下回归检查：

| 场景 | 操作 | 通过标准 |
| --- | --- | --- |
| 基础冒烟与原生合并发送 | 用一条只读工具请求验证卡片自动执行、结果自动插入并发送一次；再用 **Insert** 放入 MCP Instructions、输入草稿并用原生发送按钮或 `Enter` 发送。 | 工具执行并回传一次；手动发送时指令随草稿合并发出。 |
| 生成中延迟发送与空白规范化 | 让工具结果在模型仍显示 **Stop**（停止生成）时完成；分别等待其结束、在等待期间编辑草稿或切换会话，以及让 Quill 编辑器重排空行/空白（并验证中文发送按钮 `发送提示` / `提交`）。 | Stop 期间不提前展开丢弃结果，待 Stop 消失后自动发出一次；编辑或切会话立即取消；Quill 空白规范化不误中止。 |
| 流式中断卡片清理 | 让单调用卡片或多调用后续分段（`-s1`）在未闭合前中断流式输出；随后让同一调用继续输出并闭合，另跑一次真正截断作对照。 | 流停滞后卡片移除 `.spinner` 停止转圈，切换为中断提示态；恢复闭合后该卡告警与中断样式消失且不再重现，未闭合的兄弟分段保留告警，真正截断时告警保持。清理不改变执行/回传次数（按设置 1 次或 0 次）。 |
| Compact 分层指令与按需元工具 | 在 Compact 模式下点击 **Insert** 发送首轮指令，再触发 `tool_lookup` 与 `get_tool_schema`；临时禁用某个工具后再次查询。 | 首轮 17 个 WebCodex 工具总长 < 3,150 字符、仅直出 5 个核心工具且无旧版 `json` 冲突块；`get_tool_schema` 返回单行无 `_wc` JSON；已禁用工具不会被元工具返回。 |
| Issue #13 普通 MCP 索引与延迟可见性 | 在 Compact 模式下使用 16 个 filesystem 工具加 `commands.run_process`；再与 17 个 WebCodex 工具混用。另用超过 25 个普通工具验证预算分配。 | 16 个 filesystem 工具与 `commands.run_process` 共 17 个全部直出；混用时 WebCodex 保持 5 个核心工具且 filesystem 仍全部直出；超预算时普通服务器间分配稳定，并保留写入、搜索等不同操作。Tools 面板的直出/延迟计数与提示词一致，延迟工具仍启用并带角标。 |
| 悬浮菜单与 `Remind` 轻量重插 | 悬停 MCP 按钮检查菜单项，在已有对话中点击 **Remind** 并输入草稿发送；点击 **Hide Sidebar** / **Show Sidebar** 切换侧栏。 | 菜单包含 5 项（`Insert` / `Remind` / `Attach` / `Hide Sidebar` / `Configure`，无 `Tabs`）；**Remind** 插入 < 760 字符（开启 RTK 时 < 850）的 `MCP Reminder` 芯片且可随草稿合并发出；侧栏显隐切换正常。 |
| 历史对话刷新与失败调用防重放 | 刷新已包含历史或之前失败工具卡的 Gemini 对话；随后发起新提问（含 `/app` 首轮跳转到 `/app/<id>`）并测试流式重新生成。 | 刷新或切回旧对话时历史/失败卡片均不自动执行（仍可手动 **Run**），失败调用写入执行记录，只有当前轮次和实时流式生成的新卡片自动执行。 |
| `run_shell` 换行与正则转义保持 | 用 `pnpm test:unit` 验证 `jsonFunctionParser.test.ts` 与 Compact 指令长度预算，并在实机观察带 `<<'EOF'` / `\r?\n` 脚本调用。 | 兜底反转义不吃掉 `\r?\n`、`\\s` 等转义，WebCodex 引导切换至单引号 heredoc/字面量替换且 Compact 首轮总长仍 `< 3,150`。 |
| 同条消息多调用 JSONL 并发收尾（短/长参数） | 在 Gemini 与 AI Studio 新会话同一 `jsonl` 内并发发起 2 个调用（如 `search_project_texts` + 多文件长参数 `read_files`），让其中一个较晚完成。观察第 2 张卡闭合与结果合批回传，再展开用户消息中的 **工具结果**。 | 第 1 张卡先完成后第 2 张卡不卡转圈，完整展示参数并生成 **运行** 按钮。两张卡各自动执行一次，慢调用完成后只发送一条结果消息（不触发 60 秒阻塞）。展开后，两份输出按回传顺序各出现一次，并能对应各自的调用。 |
| 结构化 MCP 400 与单次工具超时 | 对含 `timeout_secs` 等字段的工具触发参数校验 400，再让一个只读工具超时，随后调用一次快速工具。 | 400 结果保留原文和 `Expected input_schema`。超时结果包含工具名、等待时长和重试前检查状态的提示。服务端仅收到一次慢调用，后续快速工具正常返回。 |
| 精简签名对象数组必填键与脚本入口选择 | 在 Compact 模式下点 **Insert** 后直调 `search_project_texts`，并让 Gemini 通过脚本工具执行只读统计。 | 首轮签名透出 `queries: {pattern}[]` 减少猜参 400；较长或含嵌套引号的脚本优先用已启用的 `run_script`，或 `run_shell` 显式 `shell:"bash"` + `<<'EOF'`（默认 PowerShell 用多行 here-string 管道给 `python -`）；不使用长/带引号的 `python -c`，无 `\vert{}` 或 `\_` 转义损坏。 |
| Build / Apps 首页按钮位置与工作区结果折叠 | 打开 `/app/apps` 观察 `+` 号旁 MCP 按钮对齐；进入 `/apps/<id>` 触发工具回传或发送 `Remind`。 | `/app/apps` MCP 按钮位于 `+` 号右侧同一行；`/apps/<id>` 左侧用户气泡内 `<function_result>` 与提醒自动折叠并可展开。 |
| `Remind` + 用户提问折叠与展开 | 在 Gemini、AI Studio Playground 与 Build / Apps 点击 **Remind**，输入简短提问并发送，再点击折叠条展开查看。 | 用户提问完整保留在折叠条上方，折叠条标题为 **MCP提醒** / **MCP Reminder**（非 `工具结果`），点击可展开提醒正文；正文单独提及 `<function_result>` 不被误折叠。 |
| 首轮 ID 分配、侧栏开关/行内菜单与跨会话隔离 | 在 Gemini `/app` 触发首轮 `pushState` / `replaceState` 迁移（含途中展开侧栏、打开行内 `Options` 菜单、点击被取消或 `target="_blank"` 的历史链接）；对比点击历史会话（含 `stopPropagation()`、标题为 `Options`/`More options`、站内 `A → B → A`）与在 Stop/芯片展开 300ms 窗口编辑草稿、超过 60s 仍在执行的慢调用。 | 首轮迁移及侧栏开关/行内菜单保留唯一回传（1 次）；切到其他会话或编辑草稿立即取消且清理残留芯片（0 次）；超过 60s 仍执行中的同批工具等齐后再合批发 1 次。 |

## v0.2.2 之后的变更与测试索引

表内列出用例名称中的可搜索片段。版本指行为首次引入或修复的版本；后续补写的测试也列在相应行为下。

| 版本与行为 | 预期结果 | 回归用例 |
| --- | --- | --- |
| v0.2.3 多卡流式渲染与合批 | 同一代码块的后续调用继续受监控。较慢的卡完成后只发一条消息，按顺序展示所有结果。 | [Gemini DOM] 中的 `mutationObserver and monitorNode`、`Multi-call JSONL renders final chunk`、`Multi-call batch (3 calls)`；[Playground DOM] 中的 `both Tool result render orders` |
| v0.2.3 60 秒等待上限 | 超过 60 秒后，只要有工具在运行、排队、等待自动执行或插入结果，仍须等待。工具全部完成后只发一次。 | [Gemini DOM] 中的 `60s hard cap does not bypass`、`60s hard cap still waits`、`Past 60s cap, only` |
| v0.2.3 发送竞争与草稿保护 | 等 Stop 消失、Send 延迟出现或芯片展开后发生编辑时，保留用户草稿；新结果抢占时最终只提交一个完整批次。 | [Gemini DOM] 中的 `Delayed Send button during preemption`、`User draft edit or navigation`、`User edit during 300ms`、`Tool results while automation is disabled` |
| v0.2.3 首轮 ID、侧栏和跨会话保护 | 平台分配正式 ID 时保留结果；单纯开关侧栏仍可回传；打开历史会话、会话往返或切换 Apps/Playground 时不带入旧结果。 | [导航单测]、[Gemini 导航 DOM]、[Gemini DOM] 中的 `Cancelled result in conversation A`、[Playground DOM]、[Apps DOM] 中的 `cross-mode navigation`；[ChatGPT DOM] 另测首轮 ID、编辑器替换与导航 |
| v0.2.4 深浅色卡片 | 浅色页面中的深色代码块使用深色卡片主题；工具卡、结果和提醒随宿主背景或主题切换保持可读。 | [Gemini DOM] 中的 `Light page with dark code-block`、`Dynamic theme toggles`、`color(srgb) and color-mix` |
| v0.2.4 前缀发现工具、禁用和手动运行 | 本地发现工具免远端调用；真实同后缀工具服从启用状态；Disable All 阻止自动执行和回传；倒计时时手动 Run 只执行一次。 | [元工具单测] 中的 `resolveMetaToolName`；[Playground DOM] 中的 `Prefixed local meta-tools`；[Apps DOM] 中的 `prefixed meta-tools execute locally`；[Gemini DOM] 中的 `Gemini Disable All`、`manual Run during autoExecuteDelay` |
| v0.2.4 WebCodex 发现、搜索与脚本提示 | 未展示参数按需查 schema；搜索使用声明的字段；启用的脚本工具、Bash 和 PowerShell 各有对应写法；慢构建直跑。Full、Compact、Reminder 走各自的实际输出路径。 | [提示词单测] 中的 `generateInstructionsForMode(full)`、`Full prompt`、`WebCodex search/read/edit rules`、`generateInstructionReminder`；[JSONL 解析单测] 验证转义 |
| v0.2.5 · Gemini 多轮自动执行 | 三轮 A/B/A 可复用同一 `call_id`；连续两次“继续”都执行；Redo 允许一次新执行；刷新历史、旧卡重新挂载或同一回复重绘均不额外执行。工具卡先于用户气泡到达时也能继续。 | [Gemini DOM] 中的 `Steps 10 -> 10b -> 14`、`executes second turn when prompt text repeats`、`regenerated response gets fresh turn identity`、`ignores remounted previous reply`、`wakes deferred early card` |
| v0.2.5 · Playground 卡片先于用户正文出现 | 后补正文后本轮工具执行并回传一次；旧卡、跨会话卡、已手动运行的卡和等待时已关闭自动执行的卡都不会被再次触发。 | [Playground DOM] 中的 `Late user-turn text`、`Deferred AI Studio cards with two call_ids`、`A manual Run before user text arrives`、`Deferred adoption fails closed`、`Late user-turn card stays unexecuted` |
| v0.2.5 · 流式工具卡恢复后的告警 | 同一调用恢复闭合时撤下告警、显示「运行」。全自动模式下执行一次，回传一条含一个结果块的消息。两张卡各自按闭合时机恢复，后出现的调用也能独立提示中断。 | [Gemini DOM] 中的 `Live single-call stream warns once while paused`、`Truly truncated single-call stream keeps its warning`、`Multi-call late segment clears only its own warning`、`Two paused calls recover independently`（两种出现顺序）、`XML function call clears the abrupt warning` |
| v0.2.5 · Gemini 历史气泡展开重复 | 读屏标题和可见段落各含同一条消息时只展示一份。正文真的有两条时，即使 ID 与输出相同也保留两条，顺序和换行不变。 | [Gemini DOM] 中的 `Gemini screen-reader heading and visible query lines`、`Gemini keeps other result nodes`、`Gemini auto execution and submit then expanding` |
| v0.2.6 · 开源合规、权限门控与清除卸载链接 | 产物包含 GPL/MIT/第三方声明（覆盖直接/传递 JS 依赖与 Tailwind 3.4.19 原文）且无 `Cover*`；GA 权限与统计卡片按密钥门控；Chrome 省略 `gecko`、Firefox 保留自有 ID；启动与更新主动清除旧卸载链接。 | [许可证单测]、[Manifest 单测]、[遥测单测] 中的 `clearUninstallUrl` |
| v0.2.7 · 自定义指令持久化与导入导出 | 自定义指令改由后台串行写入 chrome.storage.local，旧 localStorage 一次性迁移并清理页面副本，跨标签实时同步；导入/导出支持 JSON/纯文本及大小/格式校验，禁用态也可一键导入。 | [自定义指令存储单测]、[自定义指令持久化单测]、[自定义指令跨上下文单测] |
| v0.2.8 · Gemini 可信 400 分类与完整指令/简写自愈 | 仅在真实工具调用边界分类未知工具、`-32602` 与携带 `-32602` 的 Streamable HTTP `400`（排除 `browser_*`、无关 400 与文本启发式），经 `WeakMap` 私有授权在 Gemini 全自动下每条失败链最多补发一次完整指令；裸 `{"tool", "args"}` 简写块独立触发行内重试与条件自动补发，绝不执行裸 JSON。 | [后台错误分类单测]、[SDK 错误元数据单测]、[错误传播 DOM]、[Gemini DOM] 中的 `Gemini shorthand`、`unknown-tool batch merges`、`invalid-params result merges`、`unrelated 400`、`manual recovery` |
| v0.2.9 · 120s 分层超时、`<system>` 防误折叠与 Gemini 多语言控件/气泡修复 | 单次调用 120s + 8s 探活 + 133s IPC 桥 + 138s 队列兜底，仅 `ipc_undelivered` 重试一次且超时/400 不误判断连；字面 `<system>` 与引用 `</function_result>` 不误折叠或截断；Gemini 控件按图标与输入容器作用域跨语种识别、保留多段草稿并末尾追加芯片，纯指令/提醒气泡去重并还原换行。 | [工具超时单测]、[桥接重试单测]、[错误传播 DOM]、[Gemini DOM] 中的 `mentioning <system>`、`non-EN/ZH locales`、`icon-based Stop`、`Quill <p>-split`、`Out-of-composer`、`nested wrapper`、`appends chip payload` |
| v0.3.0 · Ubuntu / Linux Chrome 支持、独立启动脚本与双端发布 CI | Linux 独立启动脚本 `start-mcp-webcodex-linux.mjs`（与 Windows/macOS 共享脚本隔离）支持 XDG 配置发现、`lsof`/`ss -ltnp` 回环优先端口识别、`systemd --user` 安装与重装重启及 `~/.local/bin` PATH；本地 SSE MCP 验收工具加载真实发布 `.zip` 并按 Chromium 扩展 ID 匹配目标扩展；DOM 测试器适配 Linux 无沙箱参数与早退诊断；Release 工作流新增 `ubuntu-24.04` 验证门禁。 | [Linux 启动脚本单测]、[Linux 本地 SSE 服务单测]、[Linux 扩展验收脚本] |
| v0.3.3 · 共享 JSONL 记录读取与 Gemini 伪 JSONL 漂移恢复（Issue #16） | 新增纯函数 Layer 1 记录读取器（字符串感知多行扫描 + 严格优先与单尾逗号限定修复，不扩展 JSON5），Layer 2 全宿主保留跨行数组/对象参数原生类型、通过 `stripProtocolBlockWrappers` + `hasUnexpectedText` 严格拒收顶层 JSON 数组与 JS/TS 代码块并去重 `components.ts` 2 处提取；Layer 3 仅在 Gemini 识别 `type: "function_call"` 伪 JSONL 漂移、收紧命名空间分隔符唯一裸名后缀推断、解耦提示条去重与多块自动恢复重评估，始终保持 0 执行。 | [JSON 记录读取单测]、[JSONL 解析单测] 中的 `Issue #16` / `type="function_call"` / `P1 regression`、[Gemini 简写单测] 中的 `pseudo-JSONL` / `resolveDriftToolMatch`、[Gemini DOM] 中的 `Issue #16` / `pseudo-JSONL` / `multi-block drift`、[Playground DOM] 中的 `Issue #16` |
| v0.3.2 · 未知工具本地自愈、原子翻页、三态流式回滚与 Gemini 格式漂移恢复 | 三款 MCP 插件原子翻页收集完整 `tools/list`；三宿主（Playground / Build Apps / Gemini）对确认未知工具走本地零 RPC 自愈（同回复多卡合批 1 轮、每任务上限 2 轮，第 3 轮停在「▶ 运行」且支持严格 `event?.isTrusted === true` 可信手动运行与半自动模式，禁用真工具/`browser_*`/`Disable All`/历史卡/合成点击严格拦截；`google:search` 等原生搜索给出专属提示且不在 Gemini 触发完整指令补发）；`tool.store`/`mcp-client`/`useMcpCommunication` 统一由 `McpClient` 维护 fail-closed 目录信任；`confirmed_mcp` 三态流式检测与误判回滚、截断卡 `.raw-toggle` 查看原文；Gemini 简写恢复支持 `tool_call`、`arguments`/`params`/`parameters`、`{name, arguments}`、`status-footer` 与 `model-thoughts`（共享 `mightBeGeminiShorthandText` 前置过滤）。 | [翻页单测]、[未知工具策略单测]、[目录状态单测]、[元工具单测]、[提示词单测]、[JSONL 解析单测]、[Gemini 简写单测]、[Playground DOM] 中的 `Plan B:`、[Apps DOM] 中的 `Plan B Apps:`、[Gemini DOM] 中的 `Plan B Gemini:` / `tool_call` / `model-thoughts`、[ChatGPT DOM] 中的 `unknown tool local error`、[错误传播 DOM] 中的 `stale getAvailableTools` |
| v0.3.1 · 普通 MCP Compact 分区修复（#13）、Tools 延迟可见性与 WebCodex 提示词隔离 | 投影核心总量 ≤25 时普通 MCP 全量直出，超预算时按服务器轮转与操作多样性（含 `camelCase`）分配，WebCodex/Browser 延迟工具不占普通预算；WebCodex ≤5 归普通分配且无白名单时保底选 5 个；Reminder 区分省略核心名与延迟工具；Tools 面板同源展示直出/延迟计数与角标；补充 PowerShell 单引号 here-string、≤60s 短超时动态 `timeout_secs` 提示与显式 `webcodex` 命名空间隔离。 | [提示词单测] 中的 `Issue #13`、`WebCodex 17 + filesystem 16`、`>25 ordinary tools`、`camelCase operation names`、`small WebCodex subsets`、`large non-whitelist WebCodex`、`reminder omits over-budget core names`、`summarizeCompactToolVisibility`、`short default timeout`、`non-WebCodex isolation`；[元工具单测]；`packages/shared/tests/i18n.test.ts` |
| 2026-12-12 · custom 自动化覆盖补齐 | Tools 面板的 Compact 计数/延迟角标/勾选与 Full/Compact、搜索/分组投影保持同源；InstructionManager 的真实文件导入（禁用态、非法 JSON、缺字段、超大元数据、读取失败、同文件重选）与 Blob 导出/再导入；Windows 根目录计划任务的查询/注册/启动/卸载、运行中/排队冲突先于写入中止、dry-run 只提示、特殊字符路径不展开；本地混合 34 工具（16 filesystem + `commands.run_process` + 17 WebCodex）经生产提示词、`tool_lookup`/`get_tool_schema` 与 JSONL 解析执行核心工具和延迟工具各 1 次。 | [AvailableTools DOM]、[自定义指令管理 DOM]、[Windows 计划任务 CLI 单测]、[混合工具 MCP 集成] |
| 2026-12-12 · 浏览器闭环与 Windows CI | 真实独立 MCP 服务进程 + AI Studio 生产 renderer/turn gate/automation/adapter 的浏览器闭环：真实 `tools/list` 驱动生产提示词，卡片执行 core 与 deferred，markers 在真实发送 transcript 与展开结果中各 1 次；禁用卡片被 AI Studio 启用门控跳过；历史重绘不重放；服务端审计 core/deferred 各 1、禁用 0。Windows 两种安装模式的 Running/Queued 非 dry-run 均在写配置前中止；生成的查询脚本由真实 PowerShell + mock cmdlet 执行并验证根目录过滤；新增 `windows-launcher-verify` CI 作业。 | [混合浏览器闭环]、[Windows 计划任务 CLI 单测]、[AvailableTools DOM] |
| v0.3.4（Issue #11）· Gemini 新版单行胶囊 UI（React + Lexical）双架构兼容 | 旧版 Angular/Quill 与新版 React/Lexical 共用单适配器与同一组行为测试；新版 32px MCP 按钮挂入左侧 `+` 行内、芯片栏置于三列 Grid 上方；Lexical 合成粘贴防重/防跨会话泄漏/内部空白改稿保护/验证清空，并仅对胶囊 chip flush 传入自适应落地等待时限与脱敏失败诊断；轮次门禁、用户气泡防误触发、简写自愈接入统一 `geminiDom.ts`；新版用户气泡采用 React 安全非破坏性兄弟挂载折叠并支持空壳晚到、前后混排与块间正文保序。 | [Gemini 胶囊兼容 DOM]（59 项双 DOM 用例，已接入默认 `pnpm test:dom`） |
| v0.3.5 · MCP 图片附件自动挂载与合批交付闭环（Gemini + AI Studio） | 后台与内容脚本完成 PNG/JPEG/WebP 净化及限额校验（单图 4 MiB、单次 4 张、单批 12 MiB / 8 张）；工具卡片展示缩略图、超限提示与失败项精准 Retry；支持 Gemini（Quill + 胶囊 Lexical）与 AI Studio（Playground + `/app/apps`）隐藏文件框优先 + 主世界 `MCP_DROP_FILE` ACK 回退、就绪等待、重名消歧、原生图片气泡防误折叠、关闭 `autoSubmit` 跨会话隔离及用户手动提交边界重置合并/延迟提交状态。 | [MCP 图片附件 DOM]（31 项，已接入默认 `pnpm test:dom`）、[图片净化单测]、[图片附件提取单测]、[图片权限单测]、[图片批次状态单测]、[图片气泡守卫单测]、[拖拽桥接单测] |
| v0.3.5（Issue #19）· AI Studio 按钮注入第三方扩展隔离、双层自愈与多账号路径 | 插入点与 `findChatInputElement()` 严格限定在可见 AI Studio composer 根白名单（兼容 `display: contents` 自定义元素与 `/apps/<id>` `ms-code-assistant-chat .buttons-row`，移除任意 `<form>` / 裸 `textarea` 兜底）；主 `childList` + 祖先链属性双层 observer 合并 reconcile 支持 fallback→primary 迁移、临时隐藏保留恢复、旧容器隐藏后迁至新可见容器、React Root `unmount` + `popoverRenderSeq` 竞态防护及 `sidebarRestoreTimer` 清理；`isSupported()` 支持 `/u/<n>/` 多账号前缀归一化。 | [Playground DOM] 中的 9 项 `Issue #19:` 用例（`aistudio.test.ts` 共 32 项） |
| v0.3.6（Issue #9）· 自定义指令多预设保存与切换 | 后台串行语义操作（`set-enabled` / `select-preset` / `create-preset` / `update-preset` / `delete-preset` / `import-presets`，移除旧同步 `edit` 写入桥）、全版本排序（含 `revision: 0 < 1` 拒收）、分层容量守卫（仅增容操作校验，512 KiB 纯文本 / 单套 JSON 可导出上限 / 4 MiB 整包，v1 历史长正文无损升级）、`useUIStore` 只读投影与 `localStorage` 零泄漏；侧栏支持最多 50 套预设内联增删改切、删除激活项回退 `remaining[0]` 且保留总开关、编辑草稿跨标签防丢及另存恢复、单套（v1 兼容）与全量（v2 合并/覆盖）导入导出。 | [自定义指令存储单测]、[自定义指令持久化单测]、[自定义指令跨上下文单测]、[自定义指令管理 DOM]（7 项）、`packages/shared/tests/i18n.test.ts` |
| v0.3.6 · WebCodex 图片附件配额提示规则 | `buildWebCodexFileEditGuidance()` 仅在 `call_runtime_tool` 启用时动态注入 `<=4 imgs/result`、`<=8 imgs & 12MiB/turn; split across turns` 与 `>4MiB` 先经 `run_shell` 裁剪/缩放规则，覆盖 `run_shell` × `read_files` 4 种组合（动态工具名、无硬编码前缀、非 WebCodex 不受影响）；Gemini Compact 预算精确上调 +74 字符（`< 3,150`，v0.5.0 60s `< 3,260`，默认宿主维持 `< 3,070`）。 | [提示词单测] 中的 `buildWebCodexFileEditGuidance emits dynamic image inspection and quota rule`、`3150 char budget` |
| v0.3.7 · 多 MCP 服务器配置、Bearer Token / 自定义请求头与隔离存储 | 扩展设置页管理多套 `Streamable HTTP` / `SSE` / `WebSocket` 配置，凭据存入扩展源独占 IndexedDB（`chrome.storage.local` 仅镜像非敏感旧键并清理旧明文 V2），`assertTrustedSender()` 阻断内容脚本读写完整配置/凭据；`McpClient` 与三款传输插件按 `profileId:revision` 隔离请求头，支持 `Bearer ` 前缀归一化、保留/冲突头拦截、非本机明文 HTTP 警告、401/403 脱敏锁存与 SW 重启持久化、非回环源 `chrome.permissions` 门控、`inflightToolCalls` 禁切/禁改及过期 `activeRevision` 拒收；侧栏 `ServerStatus` 改为脱敏下拉切换与深链接，并更新 `linux-extension-test` 精准点击 `Save & Reconnect`；同时扩充 `InstructionManager` 导入/导出 DOM 回归（7 → 11 项）。 | [MCP 多配置单测]（18 项）、[ChatGPT DOM] 中的切服修订号门控用例（12/12）、[自定义指令管理 DOM]（11/11）、`packages/shared/tests/i18n.test.ts` |
| v0.3.8（Issue #22）· Gemini 统一漂移恢复、长参数有界容错、卡片保活与 AI Studio `?model=...` 首轮迁移 | 抽离零 DOM `protocolText.ts`（完整前缀校验尾围栏剥离 + 闭合 `parameter` 字符串内非标准反斜杠与裸 LF/CR/TAB 修复）与 `driftClassifier.ts`（`inlineCall` / `pseudoJsonl` / `malformedProtocol` + 启用命名空间未知工具名 0 执行恢复），`extractJSONObjects` 复用同一单源口径确保「查看原文」原样保留被修复参数行；`mutationObserver.ts` 补检未监控父块并按序重挂失联缓存卡片；`geminiShorthandRecovery.ts` / `functionBlock.ts` 实现 Stop→idle 单次唤醒、`<code-block>` 外挂提示条防浅色页黑底黑字与完成后自动清理滞留气泡；`aistudioTurnGate.ts` / `conversationRoute.ts` / `input-chips.ts` / `automation.service.ts` 归一化 AI Studio `?model=...` 查询串首轮迁移与芯片对账。 | [JSONL 解析单测]（19 项）、[漂移分类单测]（6 项）、[Gemini DOM]（115/115）、[Gemini 胶囊兼容 DOM]（62/62）、[Playground DOM]（37/37） |
| v0.3.9 · 末行尾围栏统一收紧、Gemini 正文+损坏协议自动恢复与近期版本回归补强 | `protocolText.ts` 将 Case 3 尾围栏剥离统一收口至末行（支持行内粘连、无换行单行、多条末条及标点/破折号/省略号短后缀，上限收紧至 12 码位并拒收引号/括号/代码符号/emoji/跨换行/长独白，保留 `isCompleteProtocolPrefix` 门禁）；`geminiShorthandRecovery.ts` 保持 `isGeminiShorthandOnlyResponse` 严格契约不变，在 `maybeRequestAutomaticRetry` 仅对全块为 `malformed_protocol` 的回复放宽零正文限制（保留 `inline_call`/`pseudo_jsonl` 零正文、Mixed-call 守卫、单次预算与 0 坏调用执行）；补齐 `packages/shared/tests/mcpProfiles.test.ts`、v0.3.7 `mcpClient` 桥接 DOM、ChatGPT/AI Studio 同配置修订号递增守卫与 Gemini M1 流式观察器 / M3 独立预算门禁覆盖。 | [共享多配置校验单测]（3 项）、[JSONL 解析单测]（19 项）、[漂移分类单测]（6 项）、[错误传播 DOM]（14/14）、[ChatGPT DOM]（12/12）、[Playground DOM]（37/37）、[Gemini DOM]（122/122）、[Gemini 胶囊兼容 DOM]（63/63） |

[Gemini DOM]: ../scripts/dom-tests/gemini.test.ts
[Gemini 胶囊兼容 DOM]: ../scripts/dom-tests/gemini-capsule-compat.test.ts
[MCP 图片附件 DOM]: ../scripts/dom-tests/mcp-image-attachments.test.ts
[Playground DOM]: ../scripts/dom-tests/aistudio.test.ts
[Apps DOM]: ../scripts/dom-tests/aistudio-apps.test.ts
[ChatGPT DOM]: ../scripts/dom-tests/chatgpt.test.ts
[Gemini 导航 DOM]: ../scripts/dom-tests/gemini-navigation.test.ts
[错误传播 DOM]: ../scripts/dom-tests/mcp-error-propagation.test.ts
[导航单测]: ../pages/content/src/render_prescript/src/provenance/spaNavigation.test.ts
[提示词单测]: ../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts
[翻页单测]: ../chrome-extension/src/mcpclient/plugins/toolsListPagination.test.ts
[未知工具策略单测]: ../pages/content/src/render_prescript/src/recovery/unknownToolPolicy.test.ts
[目录状态单测]: ../pages/content/src/stores/toolStoreUnknownCatalog.test.ts
[元工具单测]: ../pages/content/src/core/metaTools.test.ts
[JSON 记录读取单测]: ../pages/content/src/render_prescript/src/parser/jsonRecordReader.test.ts
[JSONL 解析单测]: ../pages/content/src/render_prescript/src/parser/jsonFunctionParser.test.ts
[Gemini 简写单测]: ../pages/content/src/render_prescript/src/recovery/geminiShorthandRecovery.test.ts
[许可证单测]: ../scripts/licenses/generate-third-party-notices.test.ts
[Manifest 单测]: ../chrome-extension/manifest.test.ts
[遥测单测]: ../chrome-extension/utils/telemetry-core.test.ts
[自定义指令存储单测]: ../pages/content/src/stores/customInstructionsStorage.test.ts
[自定义指令持久化单测]: ../pages/content/src/stores/customInstructionsStorePersistence.test.ts
[自定义指令跨上下文单测]: ../pages/content/src/stores/customInstructionsCrossContext.test.ts
[后台错误分类单测]: ../chrome-extension/src/background/tool-call-error.test.ts
[SDK 错误元数据单测]: ../chrome-extension/src/mcpclient/toolErrorMeta.test.ts
[工具超时单测]: ../chrome-extension/src/mcpclient/toolCallTimeout.test.ts
[桥接重试单测]: ../pages/content/src/core/contextBridgeRetry.test.ts
[Linux 启动脚本单测]: ../scripts/webcodex/start-mcp-webcodex.linux.test.mjs
[Linux 本地 SSE 服务单测]: ../scripts/linux-extension-test/mcp-sse-server.test.mjs
[Linux 扩展验收脚本]: ../scripts/linux-extension-test/run.mjs
[AvailableTools DOM]: ../scripts/dom-tests/available-tools.test.tsx
[自定义指令管理 DOM]: ../scripts/dom-tests/instruction-manager.test.tsx
[Windows 计划任务 CLI 单测]: ../scripts/webcodex/start-mcp-webcodex.windows.test.mjs
[混合工具 MCP 集成]: ../scripts/hybrid-tools/hybrid-tools.test.ts
[混合浏览器闭环]: ../scripts/dom-tests/hybrid-closed-loop.test.ts
[图片净化单测]: ../packages/shared/tests/mcpResultSanitizer.test.ts
[图片附件提取单测]: ../pages/content/src/services/resultAttachments.test.ts
[图片权限单测]: ../pages/content/src/services/resultAttachmentAuthority.test.ts
[图片批次状态单测]: ../pages/content/src/services/imageAttachmentBatch.test.ts
[图片气泡守卫单测]: ../pages/content/src/render_prescript/src/renderer/functionResultAttachmentGuard.test.ts
[拖拽桥接单测]: ../chrome-extension/public/dragDropListener.test.ts
[MCP 多配置单测]: ../chrome-extension/src/background/mcp-profiles.test.ts
[共享多配置校验单测]: ../packages/shared/tests/mcpProfiles.test.ts
[漂移分类单测]: ../pages/content/src/render_prescript/src/recovery/driftClassifier.test.ts

## 验收记录

记录提交或构建版本、Chrome 与系统版本、实际使用的工具和运行次数。分别记录构建、DOM 集成测试和实际网页的结果。尚未运行的项目标记为未验证。

### v0.3.9（2027-01-02）

- 隔离 worktree：`C:\Users\Jeff\.gemini\antigrav2x1\worktrees\MCP-SuperAssistant-G\fix_parser_trailing_fence`（分支 `fix_parser_trailing_fence`，基于 `origin/custom` `3b28734` / `v0.3.8`，包含末行尾围栏统一收紧 `9db24bd`、Gemini 正文+纯 `malformed_protocol` 自动恢复 `e2e3d9e` 与近期版本回归测试补强 `61bef3e`）。
- 本机构建与自动化回归验证（Windows 11，版本 `0.3.9` / `v0.3.9`）：
  - 构建与类型检查：生产构建 `pnpm build`（`clean:bundle` 9/9 + `turbo build` **13/13** + `generate:notices` 通过；`dist/manifest.json` 版本 `0.3.9`、`version_name` 为 `v0.3.9`，`dist/THIRD_PARTY_NOTICES.txt` 覆盖 22 个运行时依赖包并包含 `tree/v0.3.9` 链接）；`pnpm type-check` **11/11** 通过。
  - 单元测试：`pnpm test:unit` **277 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），覆盖新增 `packages/shared/tests/mcpProfiles.test.ts`（3 项）及扩充后的 `jsonFunctionParser.test.ts`、`driftClassifier.test.ts`。
  - 无头 Chrome DOM 集成测试：`pnpm test:dom` 11 个套件共 **321 / 321 全部通过**（`aistudio.test.ts` 37/37、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 122/122、`gemini-navigation.test.ts` 2/2、`gemini-capsule-compat.test.ts` 63/63、`chatgpt.test.ts` 12/12、`mcp-error-propagation.test.ts` 14/14、`available-tools.test.tsx` 10/10、`instruction-manager.test.tsx` 11/11、`hybrid-closed-loop.test.ts` 1/1、`mcp-image-attachments.test.ts` 31/31）。
- 实机 Chrome 网页验证（Windows 11 Chrome + 本地 WebCodex）：
  - 加载本次构建 `dist/` 在真实对话中运行多轮小任务回归，工具调用与自动闭环运行正常。
- 尚未实测范围：
  - 推送后的云端 CI（`macos-verify`、`ubuntu-verify` 含打包 `.zip` 加载验收、`windows-launcher-verify` 与 `publish-release` 将随 `v0.3.9` 标签自动执行）、Firefox（暂不支持）及非 WebCodex MCP server。

### v0.3.8（2026-12-29）

- 隔离 worktree：`C:\Users\Jeff\.gemini\antigrav2x1\worktrees\MCP-SuperAssistant-G\issue22_fix_screenshots`（分支 `issue22_fix_screenshots`，已 rebase 至 `origin/custom` `63b3275` / `v0.3.7`，合入 Issue #22 统一漂移恢复与活跃命名空间未知工具自愈、`protocolText.ts` 围栏与闭合 `parameter` 裸 LF/CR/TAB 及非标准反斜杠有界容错、`extractJSONObjects` 查看原文单源收口、`mutationObserver.ts` 失联卡片按序重挂、浅色页 `<code-block>` 外挂提示条与完成清理，以及 AI Studio `?model=...` 首轮迁移芯片对账修复）。
- 本机构建与自动化回归验证（Windows 11，版本 `0.3.8` / `v0.3.8`）：
  - 构建与类型检查：生产构建 `pnpm clean:bundle`（9/9）+ `pnpm exec turbo build`（**13/13**）+ `pnpm generate:notices` 通过（`dist/manifest.json` 版本 `0.3.8`、`version_name` 为 `v0.3.8`，`dist/THIRD_PARTY_NOTICES.txt` 覆盖 22 个运行时依赖包并包含 `tree/v0.3.8` 链接）；`pnpm type-check` **11/11** 通过。
  - 单元测试：`pnpm test:unit` **274 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），覆盖新增 `driftClassifier.test.ts`（6 项）及扩充后的 `jsonFunctionParser.test.ts`（19 项，含 15KB+ 裸 LF/CRLF/TAB、反斜杠紧贴裸换行、View Raw 原样保留与 NUL/`description`/缺失引号等负向边界）。
  - 无头 Chrome DOM 集成测试：`pnpm test:dom` 11 个套件共 **310 / 310 全部通过**（`aistudio.test.ts` 37/37、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 115/115、`gemini-navigation.test.ts` 2/2、`gemini-capsule-compat.test.ts` 62/62、`chatgpt.test.ts` 12/12、`mcp-error-propagation.test.ts` 11/11、`available-tools.test.tsx` 10/10、`instruction-manager.test.tsx` 11/11、`hybrid-closed-loop.test.ts` 1/1、`mcp-image-attachments.test.ts` 31/31）。
- 实机 Chrome 网页验证（Windows 11 Chrome + 本地 WebCodex，加载本次构建 `dist/`）：
  - **AI Studio Playground（`/app/prompts/new_chat?model=gemini-4-hydrogen` 与 `Neon`）**：验证带 `?model=...` 新对话首轮迁移至 `/app/prompts/<id>` 后，工具结果芯片不再消失或卡住，正常自动提交继续对话。
  - **Gemini Web（浅色模式）**：完成确定性用例 1A（双卡 `run_shell` 首卡 `command` 含真实裸换行：两卡直接解析自动运行成功、无橘红告警与多余气泡，且修复后「查看原文」单源校验经 Codex 11/11 真实 DOM 探针与单测覆盖）、用例 1B（正文+简写 JSON：提示条挂载于深色 `<code-block>` 外部浅色页面背景，文字按钮清晰可见并可正常点击），以及多轮真实小任务回归运行均正常无异常。
- 尚未实测范围：
  - 推送后的云端 CI（`macos-verify`、`ubuntu-verify` 含打包 `.zip` 加载验收、`windows-launcher-verify` 与 `publish-release` 将随 `v0.3.8` 标签自动执行）、Firefox（暂不支持）及非 WebCodex MCP server。

### v0.3.7（2026-12-27）

- 隔离 worktree：`D:\winProjects\.webcodex-worktrees\mcp-superassistant-g-mcp-server-config`（分支 `feat/mcp-server-config`，已 rebase 至 `origin/custom` `ba75ce9` / `v0.3.6`，合入多 MCP 服务器配置与鉴权管理、Codex 补充的 `InstructionManager` 导入/导出 DOM 回归用例，以及适配新版设置页的 `scripts/linux-extension-test/run.mjs` 按钮定位修复）。
- 本机构建与自动化回归验证（Windows 11，版本 `0.3.7` / `v0.3.7`）：
  - 构建与类型检查：`pnpm build` **13/13** 通过（`dist/manifest.json` 版本 `0.3.7`、`version_name` 为 `v0.3.7`，`dist/THIRD_PARTY_NOTICES.txt` 覆盖 22 个运行时依赖包并包含 `tree/v0.3.7` 链接）；`pnpm type-check` **11/11** 通过。
  - 单元测试：`pnpm test:unit` **264 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），完整覆盖新增 `chrome-extension/src/background/mcp-profiles.test.ts`（18 项）、`i18n.test.ts` 与 `generate-third-party-notices.test.ts`。
  - 无头 Chrome DOM 集成测试：`pnpm test:dom` 11 个套件共 **291 / 291 全部通过**（`aistudio.test.ts` 32/32、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 104/104、`gemini-navigation.test.ts` 2/2、`gemini-capsule-compat.test.ts` 59/59、`chatgpt.test.ts` 12/12、`mcp-error-propagation.test.ts` 11/11、`available-tools.test.tsx` 10/10、`instruction-manager.test.tsx` 11/11、`hybrid-closed-loop.test.ts` 1/1、`mcp-image-attachments.test.ts` 31/31）。
- 实机 Chrome 网页验证（Windows 11 Chrome + 本地 WebCodex + 本地 CORS Streamable HTTP 鉴权 Mock 服务，加载本次构建 `dist/`）：
  - **老配置迁移与双配置切换**：原有 WebCodex（`http://localhost:3006/sse`）自动无感迁为 `Default`；新建带 `Bearer secret-123`（含 `Bearer ` 前缀自动去除）与 `X-Env: staging` 的 Streamable HTTP 配置，验证 `401` 锁存与侧栏「前往设置修复」深链接、连接成功并执行 `demo_whoami` 闭环返回正确请求头，随后在侧栏下拉框切回 WebCodex 回归正常。
  - **表单校验与提示**：验证 `http://example.com/mcp` + Token 实时显示明文 HTTP 风险提示、切换 `WebSocket` 隐藏 Token 与自定义请求头并显示不支持提示；浏览器工具按设置页开关正常展示（只读 5 项 / 开启控制 10 项）。
- 尚未实测范围：
  - 推送后的云端 CI（`macos-verify`、`ubuntu-verify` 含打包 `.zip` 加载验收、`windows-launcher-verify` 与 `publish-release` 将随 `v0.3.7` 标签自动执行）及 Firefox（暂不支持）。

### v0.3.6（2026-12-24）

- 隔离 worktree：`D:\winProjects\.webcodex-worktrees\mcp-superassistant-g-custom-instructions-presets`（分支 `feat/custom-instructions-presets`，基线 `origin/custom` `ffb3d36` / `v0.3.5`，合入 Issue #9 自定义指令多预设管理与 WebCodex 图片附件配额提示规则）。
- 本机构建与自动化回归验证（Windows 11，版本 `0.3.6` / `v0.3.6`）：
  - 构建与类型检查：`pnpm build` **13/13** 通过（`dist/manifest.json` 版本 `0.3.6`、`version_name` 为 `v0.3.6`，`dist/THIRD_PARTY_NOTICES.txt` 覆盖 22 个运行时依赖包并包含 `tree/v0.3.6` 链接）；`pnpm type-check` **11/11** 通过。
  - 单元测试：`pnpm test:unit` **246 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），完整覆盖 `customInstructionsStorage.test.ts`、`customInstructionsStorePersistence.test.ts`、`customInstructionsCrossContext.test.ts`、`instructionGeneratorCompact.test.ts`、`i18n.test.ts` 与 `generate-third-party-notices.test.ts`。
  - 无头 Chrome DOM 集成测试：`pnpm test:dom` 11 个套件共 **286 / 286 全部通过**（`aistudio.test.ts` 32/32、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 104/104、`gemini-navigation.test.ts` 2/2、`gemini-capsule-compat.test.ts` 59/59、`chatgpt.test.ts` 11/11、`mcp-error-propagation.test.ts` 11/11、`available-tools.test.tsx` 10/10、`instruction-manager.test.tsx` 7/7、`hybrid-closed-loop.test.ts` 1/1、`mcp-image-attachments.test.ts` 31/31）。
- 实机 Chrome 网页验证（Windows 11 Chrome + 本地 WebCodex，加载本次构建 `dist/`）：
  - **多套自定义指令预设（Gemini + AI Studio 双标签页）**：完成新建预设自动进入编辑态、一键切换生效、关闭总开关不注入、中文界面默认名防重名、跨标签同步、编辑期未保存草稿不污染「直接插入」与跨标签删除后「另存为新预设」救回、单套/全量导入导出（含内联合并/覆盖确认）以及扩展原地重载持久化验收，全部通过。
  - **WebCodex 图片附件配额提示规则（Gemini + AI Studio）**：通过规则问答（Prompt 2A，10 张含 6 MiB 大图场景模型准确规划 `<=4 imgs/result`、`<=8 imgs & 12MiB/turn` 跨轮拆分与 `>4 MiB` 先经 `run_shell` 缩放）及端到端真工具实战（Prompt 2B，临时目录生成 6 张小 PNG + 1 张 `5.20 MiB` 大 PNG，模型先将大图缩放至 `503.89 KB` 再分 `4 + 3` 两轮调用 `inspect_project_artifact(action:"image")` 准确识别全部 7 张图数字并清理临时文件），外加实际任务回归测试均通过。
- 尚未实测范围：
  - 推送后的云端 CI（`macos-verify`、`ubuntu-verify`、`windows-launcher-verify` 与 `publish-release` 将随 `v0.3.6` 标签自动执行）、Firefox（暂不支持）及非 WebCodex MCP server。

### v0.3.5（2026-12-23）

- 隔离 worktree：`D:\winProjects\.webcodex-worktrees\mcp-image-attachments`（分支 `feat/mcp-image-attachments`，基线 `origin/custom` `5e4ddfd` / `v0.3.4`，含 MCP 图片附件自动挂载全链路与 Issue #19 AI Studio 按钮注入隔离修复）。
- 本机构建与自动化回归验证（Windows 11，版本 `0.3.5` / `v0.3.5`）：
  - 构建与类型检查：`pnpm build` **13/13** 通过（`dist/manifest.json` 版本 `0.3.5`、`version_name` 为 `v0.3.5`，`dist/THIRD_PARTY_NOTICES.txt` 覆盖 22 个运行时依赖包）；`pnpm type-check` **11/11** 通过。
  - 单元测试：`pnpm test:unit` **260 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），覆盖新增的 `mcpResultSanitizer.test.ts`、`resultAttachments.test.ts`、`resultAttachmentAuthority.test.ts`、`imageAttachmentBatch.test.ts`、`dragDropListener.test.ts` 与 `functionResultAttachmentGuard.test.ts`。
  - 无头 Chrome DOM 集成测试：`pnpm test:dom` 11 个套件共 **285 / 285 全部通过**（`aistudio.test.ts` 32/32 含 9 项 Issue #19 用例、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 104/104、`gemini-navigation.test.ts` 2/2、`gemini-capsule-compat.test.ts` 59/59、`chatgpt.test.ts` 11/11、`mcp-error-propagation.test.ts` 11/11、`available-tools.test.tsx` 10/10、`instruction-manager.test.tsx` 6/6、`hybrid-closed-loop.test.ts` 1/1、`mcp-image-attachments.test.ts` 31/31）。
- 实机 Chrome 网页验证（Windows 11 Chrome + 本地 WebCodex，加载 `dist/`）：
  - **AI Studio（含 Gemini Voyager 共存）**：`/prompts/new_chat` 与 `/u/0/prompts/new_chat` 下 MCP 按钮正确注入真实工具栏且侧栏正常显示；Console 纯 DOM 压测验证隐藏 `#gv-pm-panel` + 可见第三方弹窗不劫持、父容器临时隐藏恢复与纯属性隐藏自动迁移均通过；MCP 图片附件闭环验证通过。
  - **Gemini Web（含 Gemini Voyager 共存）**：MCP 图片结果自动挂载到输入框并成功完成模型多轮闭环；确认浅色代码块底色变灰系 Gemini Voyager 样式所致，扩展卡片自动跟随表面主题保持正常对比度。
- 尚未实测范围：
  - 推送后的云端 CI（`macos-verify`、`ubuntu-verify` 与 `windows-launcher-verify` 将随 `v0.3.5` 标签自动执行）、Firefox（暂不支持）及非 WebCodex MCP server。

### v0.3.3（2026-12-16）

- 隔离 worktree：`D:\winProjects\MCP-SuperAssistant-G-jsonl-drift`（分支 `fix/jsonl-reader-and-drift-recovery`，基线 `origin/custom` `e827b2a`，主目录 `feat/google-ai-mode` 未改动）。
- 本机构建与自动化回归验证（Windows 11）：
  - 构建与类型检查：`pnpm build` 13/13 通过（`dist/manifest.json` 版本 `0.3.3`，`dist/THIRD_PARTY_NOTICES.txt` 通过字节一致性校验）；`pnpm type-check` 11/11 通过；禁改边界核查确认未触碰 `mutationObserver.ts`、`automation.service.ts`、`gemini-shorthand-recovery.service.ts`、`geminiRecoveryBudget.ts`、`unknownToolPolicy.ts`、各 `turnGate`、`mcp-client.ts`、`tool.store.ts`、`instructionGeneratorCompact.ts`、`chrome-extension/src/` 与 `packages/shared/`。
  - 单元测试：`pnpm test:unit` **235 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），包含新增 `jsonRecordReader.test.ts`（5/5）及扩展后的 `jsonFunctionParser.test.ts`（15/15，含 P1 顶层 JSON 数组与 JS/TS 代码块负向）、`geminiShorthandRecovery.test.ts`（8/8）。
  - 无头 Chrome DOM 集成测试：9 个套件共 **186 / 186 全部通过**（`aistudio.test.ts` 23/23、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 104/104、`chatgpt.test.ts` 11/11，其余 5 个套件 30/30；双架构师独立复跑覆盖 AI Studio、Gemini 与 ChatGPT 套件）。
- 实机 Chrome 网页验证（Windows 11 Chrome + WebCodex）：
  - **AI Studio Playground**：连续两轮自动执行与回传通过（`webcodex.list_projects` → 跨多行带尾逗号 `items` 的 `webcodex.read_files` 正常读取无 `missing required field`，卡片「查看原文」保留完整 `items`）。
  - **Gemini Web**：Issue #16 多行带尾逗号 `read_files` 自动执行与回传通过；双代码块 `type: "function_call"` + 裸名（`read_files` / `run_shell`）+ 缺 `function_call_end` 漂移实现 0 卡片 / 0 执行并自动重插 1 次完整 MCP 指令恢复；关闭 Auto Execute 时的单条行内手动提示条与点击重插验证通过；P1 负向（TS 单引号数组包裹 `function_call_start`）0 卡片 / 0 执行验证通过；`google:search` 1ms 本地快失败不触发完整指令重插冒烟通过，随后真实多轮任务运行正常。
- 尚未实测范围：
  - AI Studio Build / Apps、ChatGPT、Firefox、macOS / Linux 实机页面以及双块流式竞态实机时序本次未在真实浏览器复测（上述范围未触碰自动化门禁，由对应无头 Chrome DOM / 单测套件回归覆盖，macOS / Ubuntu / Windows CI 将随 `v0.3.3` 标签自动执行）。

### v0.3.4（Issue #11，2026-12-19；基于 v0.3.3 rebase）

- 变更与验证记录（独立 worktree `fix/gemini-capsule-ui`，基线 `676333d` / `v0.2.9`；2026-12-15 补充胶囊限定自适应等待与脱敏失败诊断；2026-12-18 已 rebase 至最新 `origin/custom` `683c1a0` / `v0.3.3`）：
  - 本机构建与自动化回归验证（Windows 11，基于 `origin/custom` `683c1a0` / `v0.3.3`）：`pnpm build` **13/13** 通过（`dist/THIRD_PARTY_NOTICES.txt` 已生成且内容脚本包含胶囊适配代码）、`pnpm type-check` **11/11** 通过、`pnpm test:unit` **235 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例）、无头 Chrome `pnpm test:dom` 10 个套件共 **245 / 245 全部通过**（`v0.3.3` 原 9 套 186 + `gemini-capsule-compat.test.ts` 59）。
  - 基于 `v0.3.3` rebase 后的本机实机 Chrome 回归验证（2026-12-19）：用户确认 AI Studio / 旧版 Gemini 全部实机回归测试已完成通过。
  - 新版灰度胶囊界面社区实测反馈（2026-12-18）：两位灰测用户（`lostarcher` / `dreamforthat`）在补充自适应等待与诊断后的版本上反馈无异常。
  - 初版 Draft PR（`c486d67`）macOS CI（Run `#48302836967`）：构建 `13/13`、类型检查 `11/11`、单元测试 **`140/140`**、macOS Chrome DOM **`194/194`**、ZIP 许可证检查通过。
  - 初版用户实机 Chrome 回归验证（Windows 11 + Chrome `156.0.8078.47`，加载构建产物 `dist/`，配合本地 WebCodex）：
    - **AI Studio Playground**：实测 3 组新会话（每组连续 2 轮工具调用，首轮 `list_projects` + 第 2 轮只读工具）：第 1 组第 1 轮因中途疑似点击页面别处未自动执行，手动点击 **Run** 后正常回传并自动完成第 2 轮（1/1）；第 2、3 组均连续两轮各自动执行 1 次、各自动回传 1 次（未复现问题）；F5 刷新后历史卡片自动执行 0 次，手动 **Run** 可用。
    - **旧版 Gemini Web**：MCP 按钮、悬浮菜单与侧栏显隐正常；连续两轮工具调用各自动执行 1 次、各自动回传 1 次；指令与工具结果气泡折叠/展开正常；F5 刷新后历史卡片自动执行 0 次，手动 **Run** 可用。
  - 早期灰测记录（`dreamforthat`，`#7571795974`、`#7684822301`）：单次工具调用、Lexical 写入回传与用户气泡折叠已跑通；Task 模式下双芯片（约 181 行 / 3.1k 字符）曾出现 `[InputChips] Chip flush insertText returned false`（两份 `<function_result>` 均完整落地），已通过胶囊限定自适应等待时限（450~1800ms）与脱敏失败诊断处理。
- 尚未实测范围：推送后的云端 CI（将随分支推送与发布标签自动执行）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.3.2（2026-12-15）

- Windows 11 本机构建与自动化回归验证：
  - 构建与类型检查：`pnpm build` 13/13 通过（`dist/manifest.json` 版本 `0.3.2`，`dist/THIRD_PARTY_NOTICES.txt` 含 22 个运行时包声明且通过 `generate-third-party-notices.test.ts` 5/5 字节一致性校验）；`pnpm type-check` 11/11 通过；禁改边界核查确认未改动 `chrome-extension/src/background/index.ts`、`chrome-extension/src/mcpclient/core/McpClient.ts`、`chrome-extension/src/mcpclient/index.ts`、`packages/shared/` 及 `geminiRecoveryBudget.ts`。
  - Compact 字符预算实测（17 个 WebCodex 工具首轮提示词）：Gemini 口径未开启 RTK 为 **2,844** 字符（`< 3,070` 预算）、开启 RTK 为 **3,768** 字符；AI Studio 口径未开启 RTK 为 **2,622** 字符、开启 RTK 为 **3,546** 字符。
  - 单元测试：`pnpm test:unit` **222 通过 / 0 失败 / 1 跳过**（Linux 专属 CLI 用例），覆盖 `toolsListPagination.test.ts`（22/22）、`unknownToolPolicy.test.ts`（5/5）、`toolStoreUnknownCatalog.test.ts`（5/5）、`metaTools.test.ts`（9/9）、`instructionGeneratorCompact.test.ts`、`jsonFunctionParser.test.ts`、`geminiShorthandRecovery.test.ts`（5/5）、`start-mcp-webcodex.windows.test.mjs`（10/10）、`hybrid-tools.test.ts`（1/1）及 `generate-third-party-notices.test.ts`（5/5）。
  - 无头 Chrome DOM 集成测试：`pnpm test:dom` 9 个套件共 **181 / 181 全部通过**（`aistudio.test.ts` 22/22、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 100/100、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 11/11、`mcp-error-propagation.test.ts` 11/11、`available-tools.test.tsx` 10/10、`instruction-manager.test.tsx` 6/6、`hybrid-closed-loop.test.ts` 1/1）。
- 实机 Chrome 网页验证（Windows 11 Chrome + WebCodex）：
  - AI Studio（Playground / Build Apps）与 Gemini Web 实测通过：`google:search` 零 RPC 本地纠偏（且 Gemini 不再为原生搜索重插完整指令）、2 轮自动上限与第 3 轮停住/手动点击回传、禁用真工具拦截、跨心跳正常执行，以及 Gemini Task 模式 `{"tool":"webcodex.observe_jobs","arguments":{...}}` + `<model-thoughts>` + `status-footer` 格式恢复均已实机验证通过。
- 显式接受的边界与尚未实测范围：
  - 跨标签页并发切服/启停工具时的乱序响应与 Build / Apps 既有普通工具在途禁用边界保持原样；Gemini 同一回复拆分两个独立简写 `<pre>` 且生成中停止按钮提前消失的极罕见静态竞态暂不改动。
  - GitHub Actions 云端 `macos-verify`、`ubuntu-verify` 与 `windows-launcher-verify` 将在推送 `custom` 分支与 `v0.3.2` 标签后自动触发验收。

### 2026-12-12 · custom 自动化覆盖合入（`fix/unknown-tool-recovery-plan-b`，基线 `29660ce`）

- 范围：从 `codex/custom-test-coverage` 合入新增 DOM / Node / tsx 用例及最小支撑改动（`mcp-sse-server.mjs` 的混合工具清单、`start-mcp-webcodex.mjs` 的导出与入口守卫、许可证测试的 CRLF 规范化、`release-zip.yml` 的 `windows-launcher-verify` 门禁），保留本工作区既有 Plan B 实现、测试与文档；未替换或重写既有 Plan B 验收记录。
- 本工作区实测环境：Windows 11、Node 24.19.0、pnpm 9.15.1、Chrome 156.0.8078.47。
- 新增边界（本工作区实跑）：
  - `node scripts/dom-tests/run.mjs available-tools.test.tsx instruction-manager.test.tsx hybrid-closed-loop.test.ts`：17/17 通过（`available-tools` 10/10、`instruction-manager` 6/6、`hybrid-closed-loop` 1/1）。
  - `node --test scripts/webcodex/start-mcp-webcodex.windows.test.mjs`：10/10 通过，0 跳过。
  - `pnpm dlx tsx --test scripts/hybrid-tools/hybrid-tools.test.ts`：1/1 通过。
- 既有 Plan B 边界（本工作区实跑）：`pnpm test:unit` 211 项，210 通过、1 跳过（Linux 专属 CLI 用例）、0 失败；`node scripts/dom-tests/run.mjs aistudio.test.ts aistudio-apps.test.ts gemini.test.ts gemini-navigation.test.ts chatgpt.test.ts mcp-error-propagation.test.ts` 151/151 通过。合入的许可证 CRLF 规范化使此前记录的 Windows CRLF fixture 失败消失，完整许可证正文断言保留。
- 清理证据：DOM runner 结束后测试专用 Chrome 进程为 0；系统临时目录中无本次运行新建的 `mcp-sa-dom-<pid>-*` 或 `mcp-sa-linux-verify-*` 目录，仅保留既有历史目录。混合闭环的服务进程与临时目录由 runner 校验前缀后删除。
- 本次合入后又独立复跑：`pnpm type-check` 11/11、`pnpm build` 13/13 通过；完整 `pnpm test:unit` 为 211 项（210 通过、1 个 Linux 专属用例跳过、0 失败），默认 DOM 套件为 168/168。
- 未验证：真实线上 AI Studio / Gemini / ChatGPT 页面、打包 MV3 扩展下的混合工具集闭环、云端 CI 的 `windows-launcher-verify` 作业、真实系统计划任务安装。

### Plan B 未知工具本地自愈（`fix/unknown-tool-recovery-plan-b`，基线 `29660ce` / `v0.3.1`，2026-12-12）

- Windows 11 本机构建与自动化回归验证：
  - 构建与类型检查：`pnpm build` 13/13 通过；`pnpm type-check` 11/11 通过；禁改边界核查确认未改动 `chrome-extension/src/background/index.ts`、`chrome-extension/src/mcpclient/core/McpClient.ts`、`chrome-extension/src/mcpclient/index.ts`、`packages/shared/` 及 `geminiRecoveryBudget.ts`。
  - Compact 字符预算实测（17 个 WebCodex 工具首轮提示词）：Gemini 口径未开启 RTK 为 **2,844** 字符（`< 3,070` 预算）、开启 RTK 为 **3,768** 字符；AI Studio 口径未开启 RTK 为 **2,622** 字符（`< 3,070` 预算）、开启 RTK 为 **3,546** 字符；保留既有规则并新增禁止通过 JSONL 调用宿主原生工具（如 `google:search`）规则。
  - 单元测试：`pnpm test:unit` 199/201 通过（1 项 Linux 专属跳过；新增 `toolsListPagination.test.ts` 22/22、`unknownToolPolicy.test.ts` 5/5、`toolStoreUnknownCatalog.test.ts` 5/5 及 `metaTools.test.ts` / `instructionGeneratorCompact.test.ts` 全部通过；唯一 1 项失败为 Windows worktree 检出 `scripts/licenses/upstream-licenses/cfworker__json-schema@4.1.6.LICENSE` 的 CRLF 换行差异导致 `generate-third-party-notices.test.ts` 字符比对失败，与本次改动无关）。
  - 无头 Chrome DOM 集成测试（真实 `McpClient` + `contextBridge` 边界计数）：6 个套件共 **152/152** 全部通过（`aistudio.test.ts` 22/22、`aistudio-apps.test.ts` 18/18、`gemini.test.ts` 88/88、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 11/11、`mcp-error-propagation.test.ts` 11/11）。
- 显式接受的边界：
  - 跨标签页并发切服/启停工具时的乱序响应保持既有行为，不在本方案范围内引入跨标签全局分布式锁。
  - Build / Apps 既有普通工具在途禁用边界保持原样，不重写 Build / Apps 正常已知工具的交付架构。
- 待真人实机 Chrome 验证清单（尚未实机执行）：
  - [ ] AI Studio Playground / Build Apps / Gemini 三端触发 `google:search` 或编造工具名时，确认 0 远端 RPC 自动本地纠偏并列出已启用工具（不泄漏禁用工具）。
  - [ ] 连续编造未知工具达 2 轮后，第 3 轮停在「▶ 运行」；手动点击「▶ 运行」后本地报错回传 1 次，且第 4 轮若继续编造仍停在「▶ 运行」；关闭 `Auto Execute`（开启 `Auto Insert` + `Auto Submit`）时手动点「▶ 运行」同样回传 1 次。
  - [ ] 保持连接超过 20 秒跨越多次心跳后，正常调用已启用工具不受目录重置影响，执行与回传 1 次。
  - [ ] 主动断开 MCP 连接并重连后，断连期间不误触发未知工具自动恢复，重连拉齐完整工具列表后恢复自愈能力。

### v0.3.1（2026-12-11）

- Windows 11 本机构建与自动化回归验证：
  - 构建与类型检查：`pnpm build` 13/13 通过（`dist/manifest.json` 版本 `0.3.1` / `v0.3.1`，`dist/THIRD_PARTY_NOTICES.txt` 包含 `.../tree/v0.3.1`）；`pnpm type-check` 11/11 通过。
  - 单元测试：提示词单测（`instructionGeneratorCompact.test.ts` 31/31）、`i18n.test.ts`（6/6）与 `metaTools.test.ts`（8/8）全部通过；独立探针复核 Issue #13（16 filesystem + 1 commands 共 17 工具全部直出，`2,763` 字符）、30 工具 `camelCase` 操作多样性分配与 3 工具 WebCodex 子集直出。
  - 无头 Chrome DOM 回归：`pnpm test:dom` 144/144 全部通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 87/87、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10、`mcp-error-propagation.test.ts` 11/11）。
- 用户实机验证：WebCodex 提示词相关改动已在 Windows 11 Chrome + WebCodex 日常长任务中持续使用验证。
- 尚未实测范围：Issue #13 对应的真实 `server-filesystem` + `mcp-server-commands` 代理端到端网页对话闭环与新版 `AvailableTools.tsx` 侧栏角标样式目视检查（已由单测、类型检查、构建与静态审查覆盖），以及 GitHub Actions 云端 `macos-verify` / `ubuntu-verify` 发布门禁（推送与打标后自动触发）。

### v0.3.0（2026-12-10）

- 平台隔离与改动边界：
  - 新增 Linux 独立启动入口 `scripts/webcodex/start-mcp-webcodex-linux.mjs`，与 Windows / macOS 共用的 `scripts/webcodex/start-mcp-webcodex.mjs` 保持完全隔离（`start-mcp-webcodex.mjs` 与 `676333d` 基线逐字节一致）。
  - 本次未改动扩展的自动执行、插入、发送或轮次识别生产代码；共享 DOM 测试器 `scripts/dom-tests/run.mjs` 仅补充 Linux CI 启动参数、Chrome 路径打印与异常早退诊断。
- Ubuntu 24.04.5（x86_64）实机验收（Node.js 22.24.0、pnpm 9.15.1、Chrome for Testing 160.0.8195.19 独立 profile，在版本号升级至 `0.3.0` 前基于同一代码快照执行）：
  - 构建与类型检查：`pnpm install --frozen-lockfile`、`pnpm build` 与 `pnpm type-check`（11/11）全部通过。
  - 测试：`pnpm test:unit` 151 通过、1 跳过（非 Linux 路径按平台跳过）、0 失败；`CHROME_NO_SANDBOX=1 pnpm test:dom` 144/144 通过。
  - 打包 `.zip` 端到端验收：将生成的 Chrome 扩展 `.zip`（22 个文件）加载至真实 Linux Chrome，经 `pnpm test:linux-extension` 通过 Options 页与扩展后台连接本地 SSE MCP 服务，完成握手 1 次、`tools/list` 3 次、搜索与读取工具各 1 次，随机正文标记校验通过。
  - 真实 WebCodex 链路验收：使用官方 [WebCodex v0.5.1 Linux x64 运行时归档](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1)（SHA-256 已与官方 `SHA256SUMS` 核对一致），经 `start-mcp-webcodex-linux.mjs` 与本地 Proxy `0.1.9` 连接真实 Chrome 扩展，完成登录配对、项目发现、文件搜索与文件读取；服务端审计确认 `search_project_texts` 与 `read_files` 各成功 1 次且文件变更记录为 0。
  - `systemd --user` 与纯 `ss` 端口探测：验证无界面服务安装、重装（环境变量与端口变更后重启生效并替换 PID）及卸载（unit 文件移除、服务 inactive）；在仅保留 `ss`（无 `lsof`）条件下验证回环地址与 `0.0.0.0` 通配监听端口均可正确探测。
  - Linux 原生 Desktop 源码预览：因 WebCodex `v0.5.1` 尚无官方 Linux Desktop 安装包，按官方源码预览流程构建并启动（未修改 WebCodex 源码），确认项目页正常展示测试项目、Runner 与「已连接 Server」状态，且 Server 与 Runner 各仅运行 1 个进程；验收后全部测试进程与临时服务已清理。
- Windows 11 本机 `v0.3.0` 构建与回归验证（Chrome，升级 `chrome-extension/package.json` 至 `0.3.0` 后执行）：
  - 构建：`pnpm build` 13/13 通过（`dist/manifest.json` 版本 `0.3.0` / `v0.3.0`，`dist/THIRD_PARTY_NOTICES.txt` 收录 22 个打包依赖并包含 `.../tree/v0.3.0`）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:dom` 144/144 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 87/87、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10、`mcp-error-propagation.test.ts` 11/11）；`pnpm test:unit` 150 通过、1 跳过（Linux CLI 集成按平台跳过）、1 失败（既有 `generate-third-party-notices.test.ts` 在 Windows `core.autocrlf=true` 检出 CRLF 时未对 `cfworker__json-schema@4.1.6.LICENSE` 做换行符归一化；新增 Linux 相关单测 11 项全部通过、1 项按平台跳过，LF 环境下 151 通过）。
- 尚未实测范围：GitHub Actions 云端 `macos-verify` / `ubuntu-verify` 与 Release 发布任务（待推送及打标后触发）、Linux 下登录态线上 AI Studio / Gemini / ChatGPT 网页聊天发送手测（DOM 测试使用真实无头 Chrome 与模拟页面 DOM，本次未改动对应生产行为）、真实系统重启、Linux Desktop 官方安装包安装/升级/回滚（官方尚无安装包）、Windows / macOS 完整应用流程复测、Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.9（2026-12-08）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13 通过（`dist/manifest.json` 版本 `0.2.9` / `v0.2.9`，`dist/THIRD_PARTY_NOTICES.txt` 收录 22 个打包依赖并包含 `.../tree/v0.2.9`）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 140/140 通过（新增 `toolCallTimeout.test.ts` 与 `contextBridgeRetry.test.ts`）；`pnpm test:dom` 144/144 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 87/87、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10、`mcp-error-propagation.test.ts` 11/11）。
- 用户实机 Chrome 验证（Windows 11 Chrome，配合本地 WebCodex + `@srbhptl39/mcp-superassistant-proxy@0.1.9`）：
  - Gemini 实测 70 秒慢命令（`webcodex.run_shell` 转后台 Job + `observe_jobs` 55s 等待 + 后续 `echo ok`），在 Service Worker 控制台抓包确认新版仅发送 **1 次** `observe_jobs`（不再在 30 秒触发重复发送），后续命令正常执行并回传。
  - Gemini 实测纯 MCP Instructions / Reminder 气泡恢复干净展示，不再重复渲染读屏前缀（`你说 ...` / `You said ...`）、合并段落换行或残留独立 `---` 分隔线。
- 尚未实测范围：AI Studio Playground / Build Apps 真机 Chrome 手测（本次发布时 AI Studio 暂无法访问，已由无头 Chrome DOM 回归 `aistudio.test.ts` 19/19 与 `aistudio-apps.test.ts` 16/16 覆盖）、Gemini 非中英文界面（`?hl=ja`/`?hl=fr`）与多段草稿 / 字面 `<system>` 实机手测（已由无头 Chrome DOM `gemini.test.ts` 87/87 覆盖）、本次更新版本号后重新构建的 `v0.2.9` `dist/` 二次 Chrome 手测、macOS Chrome 手测（由 GitHub Actions `macos-latest` CI 覆盖构建、单测、DOM 测试与 ZIP 校验）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.8（2026-12-07）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13 通过（`dist/manifest.json` 版本 `0.2.8` / `v0.2.8`，`dist/THIRD_PARTY_NOTICES.txt` 收录 22 个打包依赖并包含 `.../tree/v0.2.8`）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 131/131 通过（新增 `tool-call-error.test.ts` 与 `toolErrorMeta.test.ts`）；`pnpm test:dom` 130/130 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 80/80、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10、`mcp-error-propagation.test.ts` 3/3）。
  - Windows WebCodex 启动脚本隔离验收：`scripts/webcodex/start-mcp-webcodex.mjs` 实测覆写 `& '' ''` 坏任务（含中文、空格、单引号、`$`、反引号路径，两种模式均退出码 `0`）、根目录运行中任务写入前中止保护、`--dry-run` 冲突提示并返回 `0`、`--uninstall` 仅影响 `\` 根任务并保留子文件夹同名任务；macOS 两份 LaunchAgent plist 与 `HEAD` 逐字节一致。
- 用户实机 Chrome 验证（Windows 11 Chrome）：
  - 用户已对本次 400 错误分类与 Gemini 自愈相关改动连续两天在实机 Chrome 中完成验证（在本次 `v0.2.8` 版本号更新前）。
- 尚未实测范围：本次重新打标构建的 `v0.2.8` `dist/` 产物未再做单独的二次 Chrome 手测（代码逻辑与前述实机验证一致，已通过全量构建、类型检查、单测 131/131 与无头 DOM 130/130 回归）、macOS 真机 `launchd` 与 macOS Chrome 手测（由 GitHub Actions `macos-latest` CI 覆盖构建、单测、DOM 测试与 ZIP 校验）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.7（2026-12-04）

- 变更与验证记录：
  - 构建：`pnpm build` 通过（`dist/manifest.json` 版本 `0.2.7` / `v0.2.7`，`dist/THIRD_PARTY_NOTICES.txt` 包含 `.../tree/v0.2.7`）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 122/122 通过（包含 `customInstructionsStorage.test.ts`、`customInstructionsStorePersistence.test.ts`、`customInstructionsCrossContext.test.ts`、`i18n.test.ts`、`manifest.test.ts`、`generate-third-party-notices.test.ts`）；代码提交 `54f3d89` 上 `pnpm test:dom` 110/110 通过（本发布提交仅含版本号与文档更新，未改动运行时代码）。
- 用户实机 Chrome 验证（Windows 11 Chrome）：
  - 验证 Gemini 与 AI Studio 跨站点/跨标签实时同步、网页刷新与原地重载扩展后持久保留、JSON/纯文本导入导出（含未勾选启用状态导入与错误格式提示），以及 `Insert` 指令生成生效。
- 尚未实测范围：macOS Chrome 本版人工手测（由 GitHub Actions `macos-latest` CI 覆盖构建、单测与 DOM 测试）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.6（2026-12-03）

- 变更与验证记录：
  - 构建：`pnpm build` 通过（`dist/manifest.json` 版本 `0.2.6` / `v0.2.6`，与 `dist-zip/extension-20261203-033700.zip` 全部 22 个文件逐字节一致，`dist/THIRD_PARTY_NOTICES.txt` 收录全部 22 个打包依赖，含 `tailwindcss@3.4.19` 完整 MIT 原文）；`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 79/79 通过；`pnpm test:dom` 110/110 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 63/63、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10）；`pnpm dev` 已在隔离副本验证种子构建与 HMR 热更新通过。
- 用户实机 Chrome 验证（Windows 11 Chrome）：
  - 同扩展 ID 从 `v0.2.5` 原地升级到 `v0.2.6` 后移除扩展，确认不再跳转 `mcpsuperassistant.ai/uninstalled`。
  - 加载最新 `dist/` 后确认选项页 **关于与开源声明** 三个按钮页内展开阅读正常且未配置遥测时统计卡片隐藏；Gemini 页面重新加载后确认侧栏设置已移除高思考开关且页面冒烟正常。
- 尚未实测范围：macOS Chrome 本版人工手测（由 GitHub Actions `macos-latest` CI 覆盖构建、单测、DOM 测试与 ZIP 门禁）、Linux 与 Firefox（暂不支持）及非 WebCodex MCP server。

### v0.2.5（2026-12-02）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13 通过（产物 `dist/manifest.json` 版本 `0.2.5` / `v0.2.5`）、`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 68/68 通过；`pnpm test:dom` 110/110 通过（`aistudio.test.ts` 19/19、`aistudio-apps.test.ts` 16/16、`gemini.test.ts` 63/63、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10）。
- 本地无头 Chrome 关键回归与正负对照：
  - Playground `Late user-turn card stays unexecuted ...`：同一 DOM 保持 Auto Execute 开启时 1 次调用 / 1 条结果消息；仅关闭 Auto Execute（Auto Insert、Auto Submit 仍开）后为 0 次调用、0 条结果消息、0 个结果芯片、无残留草稿；正文补齐前手动点 Run 时仅执行 1 次且不因重绘重跑。
  - Apps `/apps/<id> prefixed meta-tools ...`：前缀 `webcodex.get_tool_schema` 在 autoDiscovery 开、autoExecute 关时 1 次本地执行 / 1 条结果 / 0 次远端；已公布但禁用的 `srv.get_tool_schema` 0/0 且不降级为本地；开启 autoExecute 后 1 次远端调用 / 1 条结果；Disable All 下 0/0。
  - `instructionGeneratorCompact.test.ts` 新增 4 项：Full 独有结构与逐工具参数（compact 不含这些标记）、`run_script` 启用/禁用、RTK 开关与 `run_process` only、非 WebCodex 服务不串入规则。
  - Gemini `Past 60s cap, only __mcpAutoExecScheduled or only __mcpExecPending ...`：两个子例各只置一个标记，第二结果就绪前后均 0 次发送；清除该标记后仅 1 条消息且含 2 个结果块，无第二次发送。
  - Gemini 流式工具卡恢复闭合后的告警清理：单调用暂停显示 1 条告警，恢复闭合后告警消失且 2.5 秒后不重现（自动模式下执行 1 次、发送 1 条含 1 个结果块的消息）；持续缺少结束标记时保持告警且不显示「运行」；多调用代码块 3 种闭合顺序各自恢复「运行」并保留未闭合分段告警（另有 XML 闭合用例）。
- 用户实机 Chrome 验证（Windows 11 + WebCodex `run_shell`）：
  - **AI Studio Playground**（`~p1`）：PG_1 / PG_2 / PG_1 连续 3 轮，各执行 1 次并回传 1 次；F5 刷新后历史不自动执行，手动 **Run** 正常。
  - **Gemini Web**：同一 `call_id=1` 的 CMD_A / CMD_B / CMD_A 连续 3 轮、两次“继续”的 CONT_1 / CONT_2 均各执行并回传 1 次；Redo、刷新历史与手动 **Run** 正常；修复并重载扩展后展开历史工具结果气泡仅显示 1 条结果；并在加载包含流式告警清理的 `dist/` 后跑通真实字幕任务。
- 尚未实测范围：流式工具卡中断>3秒后恢复闭合的线上刻意复现（真实字幕任务已正常跑通，断流恢复时序已由 Gemini DOM 5 项新增用例完整覆盖）、AI Studio Build / Apps 与 ChatGPT 本版线上页面复测（已由无头 DOM 测试覆盖）、macOS Chrome 实机手测（由 GitHub Actions `macos-latest` CI 覆盖）、Firefox 与非 WebCodex MCP server。

### v0.2.4（2026-12-01）

- 变更范围：按宿主实际背景亮度同步深/浅卡片主题；带前缀元工具归一化、手动运行抢占与 Disable All 门控对齐；Full / Compact / Reminder 三处 WebCodex 与 RTK 提示词硬化。
- `v0.2.4` 标签内可查的用例基线为单测 64 项、DOM 77 项（Playground 13、Apps 15、Gemini 37、Gemini 导航 2、ChatGPT 10）。此处记录标签内用例数；上方 `v0.2.5` 记录包含完整回归与实机结果。
- 本指南未保留 v0.2.4 发布时的独立实机手测记录；不得据此推断线上已验证。其行为由 `v0.2.5` 新增回归与实际运行结果覆盖。

### v0.2.3（2026-11-30）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13 通过（产物 `dist/manifest.json` 版本 `0.2.3` / `v0.2.3`）、`pnpm type-check` 11/11 通过。
  - 测试：`pnpm test:unit` 63/63 通过（含 `spaNavigation.test.ts` 13 组单测）；`pnpm test:dom` 69/69 通过（`aistudio.test.ts` 12/12、`aistudio-apps.test.ts` 15/15、`gemini.test.ts` 30/30、`gemini-navigation.test.ts` 2/2、`chatgpt.test.ts` 10/10）。
  - Chrome 实测：
    - Windows 11 Chrome + WebCodex `run_shell`（**Google AI Studio Playground** `/prompts/<id>`）：加载本次构建 `dist/` 后完成 3 组实测：
      - 测试 1（关闭 `Auto Execute` 手动点击卡片 `Run` 与开启 `Auto Execute` 连续两轮调用）：两轮各执行 1 次并各自动回传 1 次，第二轮不重跑首张卡片；
      - 测试 2（同条回复并发快/慢两个 `run_shell` 调用）：快结果先返回时继续等待，慢结果完成后合并为单条结果消息自动回传，展开含两份输出且输入框无残留；
      - 测试 3（8 秒 `Auto Submit` 延迟下编辑草稿、仅折叠/展开网页左侧导航栏、切换到历史会话 B）：编辑草稿中止自动发送、仅开关左侧导航栏仍正常回传 1 次、切到 B 后 B 收到 0 条旧结果且无残留芯片（并单独对照验证普通聊天消息保存与 `A → B → A` 切换正常）。
    - Windows 11 Chrome + WebCodex（**Gemini Web** `gemini.google.com/app` 与 `/app/<id>`）：加载本次构建 `dist/` 后完成实测：在已有历史对话中接续多轮工具调用正常（不重放历史卡片，多轮自动执行、插入与发送正常）；从 `/app` 发起新对话并点击 `MCP → Insert` 触发工具调用，页面分配正式 `/app/<id>` 后首轮工具结果正常自动回传。
    - Windows 11 Chrome + WebCodex（**Google AI Studio Build / Apps** `/app/apps`）：加载本次构建 `dist/` 后完成新对话冒烟实测，流程正常未发现问题。
  - 尚未实测范围：AI Studio Build / Apps 跨应用切换等其余深层边界线上复测（新对话冒烟已实测，其余已由 `aistudio-apps.test.ts` 15/15 覆盖）、ChatGPT 线上页面（已由 `chatgpt.test.ts` 10/10 覆盖）、macOS Chrome 本版实机复测、Firefox 与非 WebCodex MCP server。

### v0.2.2（2026-11-28）

- 变更与验证记录：
  - 构建：`pnpm build`、`pnpm type-check` 全部通过。
  - 测试：`pnpm test:unit` 50/50（含 `buildUnknownToolError` 3 组单测与 `WEBCODEX RULES` 局部暴露面单测），`pnpm test:dom` 33/33（含 Gemini `Unknown tool` 原文保留回归断言）。
  - Chrome 实测：
    - Windows 11 Chrome（Gemini Web + WebCodex）：用户实测重新加载最新 `dist/` 后，`MCP → Insert` 引导生效，`search_project_texts` 将 `path` 正确放入 `queries[]` 各项、`read_files` 首次即使用 `start_line` + `limit`，无 400 报错且数秒返回结果。
  - 尚未实测范围：AI Studio 本次构建实机复测、macOS Chrome 实机复测、Firefox 与非 WebCodex MCP server。

### v0.2.1（2026-11-28）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13，`pnpm type-check` 11/11。
  - 测试：`pnpm test:unit` 46/46（含 4 组 `WebCodex v0.5.1` / `run_shell` RTK / 无前缀服务用例与 `i18n.test.ts`），`pnpm test:dom` 33/33。
  - Chrome 实测：
    - Windows 11 Chrome + WebCodex `v0.5.0`：用户实测 Gemini 与 AI Studio 端到端对话通过，直用 `~p1` 无首轮冗余 `get_tool_schema`，本地 `rtk history.db` 实测 `rtk find` 省 77.7%（1,634 -> 364 tokens）、`rtk err pnpm type-check` 省 83.1%（1,054 -> 178 tokens）、`rtk test pnpm test:unit` 省 97.4%（1,087 -> 28 tokens），且需精确数量时能按规则回退原命令核验。
  - 尚未实测范围：macOS Chrome 对本版 `rtk test`/`rtk err` 规则的实时对话复测、Windows WebCodex `v0.5.1` 实时对话验证、Intel macOS、Firefox 与非 WebCodex MCP server。

### v0.2.0（2026-11-27）

- 变更与验证记录：
  - 构建：`pnpm build` 13/13，`pnpm type-check` 11/11（Windows 本地 + GitHub Actions `macos-latest`）。
  - 测试：`pnpm test:unit` 42/42，`pnpm test:dom` 33/33（含 AI Studio & AI Studio Apps `Cmd+Enter` 用例）。
  - Chrome 实测：
    - macOS M1 (`arm64`) Chrome：用户实测 WebCodex `v0.5.1`（9 工具 `cli` 暴露面）、一键启动脚本与 Gemini / AI Studio 自动化链路通过。
    - Windows 11 Chrome：已于 `v0.1.9` 完成 WebCodex `v0.5.0` 实测；`v0.2.0` 的 macOS `Cmd+Enter` 改动保持 Windows `Ctrl+Enter` / 回车逻辑不变。
  - 尚未实测范围：Intel macOS、Firefox 与非 WebCodex MCP server。

### v0.1.9（2026-11-27）

- **环境与自动化校验（Windows 11）**：`pnpm type-check`（11/11 包通过）、`pnpm test:unit`（42/42 通过，含 Gemini `Remind` `python -c` 与 `< 750` 字符断言）、`pnpm test:dom`（33/33 通过：`aistudio.test.ts` 10/10、`aistudio-apps.test.ts` 11/11、`gemini.test.ts` 12/12）、`pnpm build`（13/13 通过，生成 `dist/`）。
- **Chrome 实机已验证（WebCodex MCP 工具）**：
  - **AI Studio Build / Apps（`/app/apps` 与 `/apps/<id>`）**：`MCP` 按钮已对齐在 `+` 号同一行；首页首轮迁移及工作区双卡并发正常执行并总结；工作区工具结果折叠及 `Remind` 合并发送折叠展开已验证通过。
  - **Gemini Web & AI Studio Playground**：`Remind` + 用户提问折叠为 **MCP提醒**（保留提问正文且可点击展开全文）已验证通过。
- **本版尚未在真实 Chrome 复测范围**：Gemini `Remind` 新增 `python -c` 10 字符词缀后的实机提示文本与长对话跟随效果（已由 `instructionGeneratorCompact.test.ts` 单元测试覆盖）、Firefox 与非 WebCodex MCP 服务。

### v0.1.8（2026-11-27）

- **环境与自动化校验（Windows 11）**：`pnpm type-check`（11/11 包通过）、`pnpm test:unit`（42/42 通过，含 `instructionGeneratorCompact.test.ts` 与 `{pattern}[]` / Gemini 2,400 字符预算断言）、`pnpm test:dom`（31/31 通过：`aistudio.test.ts` 10/10、`aistudio-apps.test.ts` 10/10、`gemini.test.ts` 11/11 含多卡并发第 2 卡收尾与结构化 400 原文保留用例）、`pnpm build`（13/13 通过，生成 `dist/`）。
- **Chrome 实机已验证（WebCodex MCP 工具）**：
  - **Gemini Web**：同一 `jsonl` 并发双调用（短参数与 4 文件长 `items` 参数）两卡均正常收尾并合并回传；首轮不先查 schema 直调 `search_project_texts`（`queries: {pattern}[]`）一次成功；`read_files` 误传 `end_line` 触发 20ms 400 时原文保留 schema 并自动纠偏重试；`run_shell` 只读统计优先生成 `python -c` 脚本且执行正常。
  - **Google AI Studio**：打开历史对话滚动重渲染不自动回放；新会话连续两轮与同轮双卡并发（`search_project_texts` 105ms + `read_files` 28ms 结构化 400 原文保留）均正常收尾、执行并单次合并自动回传。
- **本版尚未在真实 Chrome 实测范围**：AI Studio Build / Apps（`/app/apps`、`/apps/<id>`）实机页面（本轮以 `aistudio-apps.test.ts` 10/10 无头 DOM 测试回归通过为主）、Firefox 与非 WebCodex MCP 服务。
