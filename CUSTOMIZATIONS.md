# MCP SuperAssistant G — 技术定制与内部更新日志

<p align="center">
  <strong>中文</strong> &bull; <a href="CUSTOMIZATIONS.en.md">English</a>
</p>

<p align="center">
  <a href="README.zh-CN.md">返回 README</a> &bull; <a href="CHANGELOG.md">用户版更新记录</a>
</p>

本仓库是基于 MCP SuperAssistant v0.7.3 的公开社区增强版本：

- `main` 分支保留了上游 MCP SuperAssistant 提交 `30bb2045e630d7db3547179f374c15af6f308924` 的源码快照。
- `custom` 分支包含本地整合构建以及全部定制修改。
- 本地标签 `baseline-v0.7.3-local` 保留了重建分支历史前的整合基线；公开仓库展示新的快照提交历史。

本仓库并非 MCP SuperAssistant 官方发布版，上游原版仓库地址为 https://github.com/srbhptl39/MCP-SuperAssistant 。

## 基线中的定制改动

基线包含已验收的本地改动，涵盖 Gemini 自动发送控制、AI Studio 历史轮次隔离门禁、WebCodex RTK 引导指令以及 WebCodex 文件编辑策略提示。相对 `main` 分支的完整源码差异可在 `custom` 分支直接对比查看。

本地联调环境参考 WebCodex 0.5.0 与 RTK 0.49.0。本地 Runner 配置、CrewDispatch 凭据、浏览器配置目录、私有日志及本机启动脚本等敏感或机器相关文件均已排除在仓库之外。

<a id="crewdispatch-opt-in-proxy-configuration"></a>
## CrewDispatch 代理配置开关

原版代理会直接加载 `mcpServers` 下的全部条目，不支持 `enabled` 字段。为在不给代理打补丁的前提下实现 CrewDispatch 按需启用，可在托管配置文件中将既有 `mcpServers` 条目与 `crewdispatch` 开关写在一起，再通过脚本生成真正传给代理的配置文件。

`scripts/crewdispatch-config/mcp-servers.example.json` 默认关闭 CrewDispatch。将其复制为 `scripts/crewdispatch-config/mcp-servers.json`，并填入你现有的 MCP 服务器配置（包括所需的请求头 `headers`）。如需启用，填写本地已安装的 CrewDispatch MCP 入口路径并开启开关：

```json
"crewdispatch": {
  "enabled": true,
  "command": "node",
  "args": ["<已安装的 CrewDispatch MCP 入口绝对路径>"]
}
```

仅当 `enabled` 严格为布尔值 `true` 时，生成脚本才会把 `mcpServers.crewdispatch` 作为 `stdio` 条目写入输出配置；缺省或为 `false` 时会自动省略 CrewDispatch（即使原配置中存在旧的 `crewdispatch` 条目）。其余服务器条目及其 `headers` 会原样复制；托管源文件不会被改写，且不要直接把托管源文件传给代理进程。

生成配置并启动代理：

```bash
node scripts/crewdispatch-config/generate-config.mjs --input scripts/crewdispatch-config/mcp-servers.json --output scripts/crewdispatch-config/mcp-servers.generated.json

npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config scripts/crewdispatch-config/mcp-servers.generated.json --outputTransport sse --port 3006
```

修改开关后，重新执行生成脚本并重启代理即可生效（运行中的代理不会热重载配置）。本地 `mcp-servers.json` 与生成结果文件均已加入 `.gitignore`，请勿将真实路径、请求头与 token 提交到仓库或公开输出中。

<a id="mcp-server-profiles-guide"></a>
## MCP 服务器多配置、鉴权与升级指南

<details>
<summary>展开查看：老用户升级说明、直连 vs. Proxy 对照与多配置上手步骤</summary>

### 老用户升级后需要做什么？

升级后，原有 `mcpServerUrl` 与 `mcpConnectionType` 会自动幂等迁移为激活配置 **`Default`**，无需重新配置：

1. **原本连接本机 MCP（`localhost` / `127.0.0.1` / `[::1]`，如 WebCodex 或本地 Proxy）**：**什么都不用改**，加载新版本后自动迁移为 `Default` 并直接连接。
2. **原本连接非本机 HTTP/HTTPS MCP（局域网 IP 或公网域名）**：同样自动迁移为 `Default`；若扩展此前未获得该源的主机权限，首次连接会提示「前往设置修复 → 授权并重连」，确认一次即可（`ws://` / `wss://` 不受此限制）。

> 出于凭据安全隔离，侧栏 `⚙` 只保留「服务器配置」下拉切换与「重连」，不再在网页内联编辑地址或凭据；后续如需修改 `Default` 的地址或协议，点侧栏 `⚙` → **「在设置中管理」** 即可。

### 直连配置 vs. 仍需 Proxy

扩展同一时间只激活连接 **1 个** MCP 端点，且浏览器扩展无法直接启动本地 `stdio` 进程：

| 使用场景 | 接入方式 | 说明 |
| --- | --- | --- |
| **单个**支持 `Streamable HTTP` / `SSE` / `WebSocket` 的 MCP 服务（含 Bearer Token / 自定义请求头） | **直接配置** | 在扩展设置页直接填写地址与鉴权，无需 Proxy |
| **多个**网络 MCP 服务，**轮流切换使用**（每次只连其中一个） | **直接配置（多 Profile）** | 在设置页新建多个配置，日常在侧栏下拉框一键切换 |
| **多个** MCP 服务，要在**同一对话中同时启用**（聚合工具） | **仍需 Proxy** | 用 `mcp-superassistant-proxy` 聚合成 1 个地址，扩展连该 Proxy 地址 |
| 本地 **`stdio`** MCP 服务（命令行进程类工具） | **仍需 Proxy** | 浏览器不能直接拉起 `stdio` 进程，需经 Proxy 转为 `SSE` / `Streamable HTTP` / `WebSocket` 后再连 |

### 多配置与鉴权上手（3 步）

1. **打开设置页**：侧栏点齿轮 `⚙` → **「在设置中管理」**（或右键浏览器扩展图标 → **选项**）。
2. **新建或编辑配置**：点 **「+ 新建配置」**（或编辑 `Default`），填写名称、传输方式与地址，按需填写 **Bearer Token**（误带 `Bearer ` 前缀会自动去除）与 **自定义 HTTP 请求头**（`WebSocket` 不支持 Token / 自定义请求头；非本机地址建议使用 `https://`），点 **「创建配置」** 或 **「保存并重连」**（首次连非本机 HTTP/HTTPS 域名需按弹窗确认一次主机权限）。
3. **日常切换与排错**：在侧栏 `⚙` 的 **「服务器配置」** 下拉框一键切换即可自动刷新工具列表；遇 `401` / `403` 鉴权失败会锁存报错，点 **「前往设置修复」** 更新凭据后 **「保存并重连」** 恢复。凭据仅保存在扩展隔离存储（IndexedDB）中，不会暴露给网页脚本。

</details>

## 技术更新日志

以下记录各版本的具体实现细节与故障根因分析。面向用户的简要更新说明见 [README.zh-CN.md](README.zh-CN.md) 与 [CHANGELOG.md](CHANGELOG.md)。

### v0.3.9（2027-01-02）

- **统一并收紧末行尾围栏剥离规则（`protocolText.ts`）：**
  - 将 Case 3 尾围栏剥离统一收口到最后一行（```` lastLine.includes('```') ```` 快速路径，严禁跨换行），以单一正则 `` /`{3,}[ \t]*([\p{L}\p{M}\p{N}\p{Pd}\p{Po} \t]{1,12})$/u `` 配合禁字符集 `/[\p{Quotation_Mark}#%&*\/:;@\\]/u` 实现：在继续要求前置内容严格通过 `isCompleteProtocolPrefix`（闭合至 `function_call_end`）的前提下，同时覆盖独立末行与行内粘连（含无换行单行与多条调用末条，如 ```` }``` 방 ````、```` } ``` 發行 ````）及常见标点/破折号/省略号短后缀（如 ```` ```。 ````、```` ``` — ````、```` ``` … ````）；同时将允许后缀长度收紧至 12 个 Unicode 码位，显式拒收中英文引号、各类括号、代码符号、emoji、额外反引号、跨换行后缀及长段思考独白（被拒长独白交由损坏协议恢复兜底）。
- **放宽 Gemini「正文 + 纯损坏协议块」自动恢复（`geminiShorthandRecovery.ts`）：**
  - 保持导出函数 `isGeminiShorthandOnlyResponse` 的严格零正文契约与既有边界不变，抽离内部 `hasResponseBodyProse`（完整保留既有 34 个宿主忽略选择器）与 `inspectRecoveryResponse`；在 `maybeRequestAutomaticRetry` 中保留全部既有门禁（全自动、可信回传令牌、单次恢复预算、Mixed-call 守卫、全部候选工具已启用等），仅当回复内所有顶层源 `<pre>` 均分类为 `malformed_protocol` 时豁免零正文校验，使「过渡说明 + 损坏协议块」可自动触发 1 次完整指令重传（0 坏调用执行），同时继续对 `inline_call` / `pseudo_jsonl` 保持零正文护栏并拦截普通代码块与混合调用。
- **自动化回归测试补强：**
  - 新增 `packages/shared/tests/mcpProfiles.test.ts`（接入 `package.json` `test:unit`，覆盖 `validateProfileConfig`、`isNonLoopbackHttpWithCredentials`、`isLoopbackUrl`，`pnpm test:unit` 增至 **277 通过 / 0 失败 / 1 跳过**）；扩充 `mcp-error-propagation.test.ts`（11 → 14，补齐 v0.3.7 内容脚本 `mcpClient` 桥接心跳、配置变更广播与 `forceReconnect` 终态）、`chatgpt.test.ts`（12/12，新增同配置仅修订号递增阻断自动执行）、`aistudio.test.ts`（37/37，新增延迟卡片同配置修订号递增 0 RPC / 0 提交）、`gemini.test.ts`（115 → 122，覆盖 Option 1 正/负边界、M1–M4 联合矩阵，并加固 M1 纯 `MutationObserver` 流式路径与 M3 独立恢复预算门禁）及 `gemini-capsule-compat.test.ts`（62 → 63），11 套无头 Chrome DOM 测试共 **321 / 321 通过**。

### v0.3.8（2026-12-29）

- **统一协议纯文本有界容错与原文展示单源收口（`protocolText.ts`、`jsonFunctionParser.ts`）：**
  - 新增零 DOM 依赖模块 `pages/content/src/render_prescript/src/parser/protocolText.ts`：实现完整协议前缀校验的独立尾围栏候选剥离（解决完整闭合调用块末行粘连如 ```` ```發行 ```` 的窄后缀误判 `hasUnexpectedText`）；在 `parseProtocolRecord` 中仅针对已闭合且严格 `JSON.parse` 失败的 `parameter` 记录，执行字符串内有界修复——涵盖非标准反斜杠转义（`\s`、`\d`、`\.` 等）及裸 LF（`0x0A`）/ CR（`0x0D`，保留 CRLF）/ TAB（`0x09`）与反斜杠紧贴裸换行边界，继续严格拒绝其余 `0x00-0x1F` 控制字符、引号/括号结构损坏与非 `parameter` 记录（如 `description` 裸换行）。
  - `jsonFunctionParser.ts` 按 segment 统一单/多调用完整性门禁，并在 `extractJSONObjects`（供 `<> 查看原文` 调用）中对 `{...}` 复用 `parseJsonObjectLenient` + `parseProtocolRecord` 校验并原样输出 `jsonStr`，修复被修复参数行在「查看原文」中缺失的问题。
- **统一 Gemini 漂移分类、同命名空间未知工具自愈、Observer 卡片保活与提示条锚定/清理（#22）：**
  - 新增零 DOM 依赖模块 `pages/content/src/render_prescript/src/recovery/driftClassifier.ts`：以静态有序 `DRIFT_RECOGNIZERS` 统一覆盖 `inlineCall`（含 3 键裸 JSON、`function_call` 内联参数与 `{name, parameters}` JSON Schema 拦截）、`pseudoJsonl` 与 `malformedProtocol`（含损坏长参数与未闭合结构），并支持按当前动态启用 MCP 工具目录的命名空间边界恢复编造工具名（如 `webcodex.read_project_files`），全程保持 0 执行、仅走 `NAK` 协议纠偏重传。
  - `geminiShorthandRecovery.ts`、`geminiTurnGate.ts` 与 `functionBlock.ts`：正文作用域优先锁定 `message-content` / `[data-model-response-turn-id]` 并剥离宿主高峰提示卡等状态横幅；复用 `geminiTurnGate` 在 Stop 消失时派发单次 idle 唤醒突破 30s 盲区；恢复提示条与手动恢复入口共用 `resolveBannerAnchor` 挂载至可见 `<code-block>` 外部，消除浅色页深色代码块内黑底黑字；卡片进入终态或从未完成恢复完成时派发 `mcp:function-call-completed`，在整条回复无残留未完成卡与未处理漂移 `<pre>` 时自动清理过时 `[data-mcp-shorthand-hint]`（不误删手动错误入口）。
  - `observer/mutationObserver.ts`：新增批内未监控 enclosing target 去重补检，以及源 `<pre>` 失联缓存卡片按 segment 顺序重挂机制，保留兄弟卡片顺序与运行中/已完成结果且不重置执行去重记录。
- **AI Studio 带 `?model=...` 新对话首轮迁移与芯片对账修复（`aistudioTurnGate.ts`、`conversationRoute.ts`、`input-chips.ts`、`automation.service.ts`）：**
  - 统一 AI Studio Playground 首轮路由与芯片归属比对为同源+同 `pathname` 归一化（容忍 `?model=...` 查询串与 `#hash`，继续拦截 `fromKey === toKey`、跨会话与 `/u/<n>/` 多账号切换）；`migrateFirstTurnToolResultChips` 校验 `sessionId` 且不覆写芯片原 `sessionId`，并将 `automation.service.ts` 3 处 `pruneChipsNotForHref` 收口至 `reconcileToolResultChips`；同步让 `scripts/dom-tests/run.mjs` 的 `location` mock 正确解析 `pathname`/`search`/`hash`。
- **测试覆盖：**
  - 新增 `driftClassifier.test.ts` 并扩充 `jsonFunctionParser.test.ts`（`pnpm test:unit` 增至 **274 通过 / 0 失败 / 1 跳过**）；扩充 `gemini.test.ts`（104 → 115）、`gemini-capsule-compat.test.ts`（59 → 62）与 `aistudio.test.ts`（32 → 37），11 套无头 Chrome DOM 测试共 **310 / 310 通过**。

### v0.3.7（2026-12-27）

- **多 MCP 服务器配置管理、Bearer Token / 自定义请求头与隔离存储架构：**
  - **共享契约与校验（`packages/shared/lib/mcpProfiles.ts`、`packages/shared/index.mts`、`en.ts` / `zh-CN.ts`）：** 定义 `McpProfilesStorageV2`（`schemaVersion: 2`、`activeProfileId`、单调递增 `activeRevision`、`profiles[]`、`latchedError`）与脱敏视图 `RedactedMcpServerProfile` / `McpProfilesSummary`；实现纯函数 `normalizeBearerToken()`（剥离误带 `Bearer ` 前缀）、`buildEffectiveHeaders()`（Fast Path 无凭据时返回 `undefined`、校验并拒收 CR/LF、重复头、保留/禁止请求头及与 Bearer Token 冲突的 `Authorization`）、`normalizeOriginPattern()`、`validateProfileConfig()` 与 `isNonLoopbackHttpWithCredentials()`。
  - **扩展源隔离存储、连接管理与消息安全门控（`chrome-extension/src/background/mcp-{profile-store,connection-manager,message-router,error-classifier,sender-gate}.ts`、`background/index.ts`、`chrome-extension/src/mcpclient/**`）：** 将含凭据的 V2 配置存入扩展源独占 IndexedDB（`mcp-superassistant-profiles-secure`），首次加载幂等迁移 V1 `mcpServerUrl` / `mcpConnectionType` 为 `Default` 且仅在 `chrome.storage.local` 镜像非敏感旧键（清理旧明文 V2）；通过 `assertTrustedSender()` 严格限制完整配置读取与变更（含旧 `mcp:update-server-config`）仅允许扩展设置页调用；`McpClient` 与 `SSEPlugin` / `StreamableHttpPlugin` / `WebSocketPlugin` 支持按 `connectionKey`（`profileId:revision`）严格隔离每次连接的请求头、401/403 脱敏分类与锁存（阻断心跳覆盖并跨 SW 重启持久化）、非回环源 `chrome.permissions` 校验、`inflightToolCalls` 期间禁切/禁改及 `activeRevision` 过期工具调用拒收。
  - **设置页与脱敏侧栏 UI（`pages/options/src/McpProfilesCard.tsx`、`Options.tsx`、`mcp.ts`、`ServerStatus.tsx`、`connection.store.ts`、`mcp-client.ts`、`functionBlock.ts`、`components.ts`）：** 扩展设置页新增多配置管理卡片（增删改切、Bearer Token 与敏感请求头显隐、非本机明文 HTTP 警告、WebSocket 禁用头提示、同步用户手势请求主机权限与本地主机权限兜底按钮）；侧栏 `ServerStatus` 移除内联地址/凭据输入，仅保留脱敏下拉切换、重连及「前往设置修复 / 在设置中管理」深链接，自动执行队列绑定 `expectedProfileId` / `expectedRevision` 防切服串台；同步更新 `scripts/linux-extension-test/run.mjs` 以精准点击新版设置页的 `Save & Reconnect`（`data-testid="mcp-save-reconnect"`）。
- **测试覆盖与文档同步：**
  - 新增后台单测 `chrome-extension/src/background/mcp-profiles.test.ts`（18 项，接入 `package.json` `test:unit`）与 `scripts/dom-tests/chatgpt.test.ts` 切服修订号门控用例；扩充 `scripts/dom-tests/instruction-manager.test.tsx`（7 → 11 项，覆盖文件读取失败、缺字段、同文件重复导入与真实 Blob 导出再导入闭环）；同步更新 `README*.md`、`CUSTOMIZATIONS*.md` 与 6 份 `WEBCODEX_*.md`。

### v0.3.6（2026-12-24）

- **自定义指令多预设保存与跨标签强一致切换（Issue #9）：**
  - **共享 v2 契约与后台串行语义操作（`packages/shared/lib/custom-instructions.ts`、`chrome-extension/src/background/custom-instructions.ts`）：** 将 `chrome.storage.local['mcp_custom_instructions']` 演进为 `schemaVersion: 2`（`presets[]`、`activePresetId`、`customInstructionsEnabled`、单调递增 `revision`，不存冗余顶层正文），v1 记录惰性无损包装为 `revision: 0`（不因新上限丢弃历史长正文），首次写操作升级落盘为 v2；移除无目标 ID 的旧同步 `edit` 写入桥，所有写操作统一走带 `presetId` 的语义化队列（`set-enabled` / `select-preset` / `create-preset` / `update-preset` / `delete-preset` / `import-presets`），删除激活项固定回退到 `remaining[0]` 且保留总开关，禁止删除最后 1 套；仅增容写操作受分层容量约束（纯文本 512 KiB 预检、单套沿用 `CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES` 兼容 ~1 MiB 长正文并按 `enabled: false` 最坏情况校验、整包 4 MiB 存储 / `4 MiB + 64 KiB` Bundle 导出），只读/缩容操作（开关、切换、删除）永不被 `too_large` 锁死。
  - **全版本排序、只读投影与 `localStorage` 隔离（`customInstructionsStorage.ts`、`ui.store.ts`、`stores/index.ts`、`useStores.ts`）：** 客户端全版本排序无条件拦截 `record.revision < lastAppliedRevision`（含 `revision: 0 < 1`）；预设列表存放在 `useUIStore` 非持久化顶层字段，单次 `setState` 原子投影到只读 `preferences.customInstructions*`（收窄 `updatePreferences` 类型并移除旧写旁路），让下游 `instructionPipeline.ts`、`instructionGenerator*.ts`、`gemini-shorthand-recovery.service.ts` 与 `MCPPopover` 保持零改动且绝不向宿主页 `localStorage` 泄漏预设数据。
  - **320px 侧栏内联预设管理与防丢草稿（`InstructionManager.tsx`、`en.ts` / `zh-CN.ts`）：** 新增预设选择器与内联新建（回车即进编辑态）、重命名、二次确认删除（按 `actionTargetPresetId` 锁定目标且 `!isMutatingPreset` 防自身删除误闪错误），中文界面下对未改名默认预设 `Default`→`默认` 防止重复创建并保持底层中性命名；编辑期间锁定切换/管理/导入并按 `editingPresetId` 定点保存，未保存草稿不污染 `instructionsState`，遭遇跨标签删除（`preset_not_found`）或 `too_large` 失败均保留草稿并提供「另存为新预设」恢复；支持 v1 兼容单套导出、`schemaVersion: 2` 全量导出与导入时的内联「合并导入（保留当前激活项与总开关）/ 覆盖全部 / 取消」（带后台 `requireInitialEmpty` 竞态守卫）。
- **WebCodex 图片附件配额提示规则（`webcodexInstructions.ts`、`instructionGeneratorCompact.test.ts`、`docs/testing.md`）：**
  - 在 `buildWebCodexFileEditGuidance()` 仅当 `call_runtime_tool` 启用时动态注入单次 `<=4 imgs/result`、单轮 `<=8 imgs & 12MiB/turn`（需跨轮拆分）及 `>4MiB` 先经 `run_shell` 裁剪/缩放规则，覆盖 `run_shell` 与 `read_files` 启用/禁用的全部 4 种工具面组合（均使用动态工具名、无硬编码前缀，非 WebCodex 服务不受影响）；Gemini Compact 预算基准随之精确上调 +74 字符（`< 3,070` → `< 3,150`，v0.5.0 60s 场景 `< 3,200` → `< 3,260`，默认宿主维持 `< 3,070`）。

### v0.3.5（2026-12-23）

- **MCP `ImageContent` 图片附件自动挂载与合批交付闭环（Gemini + AI Studio）：**
  - **共享限额、净化与权威交付守卫：** 新增 `packages/shared/lib/imageResultLimits.ts`（`MAX_SINGLE_IMAGE_BYTES = 4 MiB`、`MAX_IMAGES_PER_TOOL_RESULT = 4`、`MAX_SINGLE_RESULT_IMAGE_BYTES = 12 MiB`、`MAX_BATCH_IMAGE_BYTES = 12 MiB`、`DEFAULT_MAX_BATCH_IMAGES = 8`，白名单 MIME `image/png` / `image/jpeg` / `image/webp`）与 `packages/shared/lib/mcpResultSanitizer.ts`，在后台 `McpClient.ts` / `background/index.ts` 与内容脚本 `context-bridge.ts` / `resultAttachments.ts` / `resultAttachmentAuthority.ts` 边界做结构化净化、超限截断与权威归属校验，避免对含图片块结果执行 `JSON.stringify()` 塞入巨长 base64。
  - **独立批次状态机与用户提交边界隔离：** 抽取 `pages/content/src/services/imageAttachmentBatch.ts`（`ImageAttachmentBatchState`）并与 `pages/content/src/render_prescript/src/provenance/userSubmissionBoundary.ts` 及三端 turn gate（`geminiTurnGate.ts`、`aistudioTurnGate.ts`、`aistudioAppsTurnGate.ts`）联动；在 `automation.service.ts` 中统一处理并行带图结果合批、重名消歧（如 `loss.png` → `loss-2.png`）、按文件名多集合确认与部分失败精准重试、关闭 `autoSubmit` 时的跨会话批次隔离，以及用户手动发送边界立即清空待合并/延迟提交状态与旧批次。
  - **适配器附件管线与渲染器守卫：** 加固 `gemini.adapter.ts`、`aistudio.adapter.ts`、`aistudio-apps.ts`、`mistral.adapter.ts`、`chatInputHandler.ts` 及主世界桥接 `chrome-extension/public/dragDropListener.js`（作用域内隐藏 `input[type="file"]` 优先 + `DataTransfer` 拖拽/主世界 `MCP_DROP_FILE` ACK 回退 + `AbortSignal` 取消 + 上传 spinner / 发送按钮就绪等待）；在 `components.ts`、`styles.ts` 与 `functionResult.ts` 中新增卡片缩略图网格、超限错误条、Retry 按钮及原生用户图片气泡防误折叠保护；在 `webcodexInstructions.ts` 中新增 `inspect_project_artifact(action:"image")` 图片查看规则提示。
- **AI Studio 第三方扩展共存隔离、按钮自愈迁移与多账号路由支持（Issue #19）：**
  - **可见性与 composer 根白名单收口（`aistudio.adapter.ts`）：** 新增 `isElementVisible()`（排除 `[hidden]`/`[inert]`/`[aria-hidden="true"]`、`display: none`、祖先 `opacity: 0` 与自身 `visibility: hidden|collapse`，正确跳过 `display: contents` 自定义元素的 `checkVisibility()` 误杀，仅对交互控件要求 `getClientRects().length > 0` 避免误杀空 `.buttons-row`）与 AI Studio composer 根白名单（`ms-prompt-box, .prompt-box-container, ms-prompt-input-wrapper, .prompt-input-wrapper, ms-code-assistant-chat, ms-applet-generator-form`，不含裸 `footer`）。`findButtonInsertionPoint()`、`findRunButton()`、`findAddMediaButton()` 与 `findChatInputElement()` 均改为按 tier 逐组遍历可见候选并严格约束在白名单根内，彻底移除任意裸 `textarea` 与任意 `closest('form')` 兜底，防止 Gemini Voyager 隐藏 `#gv-pm-panel` 或前置可见第三方弹窗劫持，同时完整保留 `/apps/<id>`（`ms-code-assistant-chat .buttons-row`）工作区路径。
  - **双层 Observer 合并 reconcile 与 React Root 竞态保护：** 主 `mutationObserver` 在 `document.body` 上仅监听 `childList + subtree`，另由 `ancestorObserver` 仅对 `#mcp-button-wrapper` 自身祖先链逐节点（`subtree: false`）监听 `class`/`style`/`hidden`/`aria-hidden`/`inert` 并通过 `ensureAncestorObserver()` 在祖先链变化时自动重绑；合并去抖的 `reconcileMCPButton()` 支持重复/游离节点清理（兼容 `MCPPopover` 内部嵌套 `#mcp-popover-container`）、`fallback` → `primary` 原节点迁移、父容器临时隐藏保留恢复、旧父容器隐藏后自动迁移至新可见容器；保存 `mcpPopoverRoot` 与自增 `popoverRenderSeq` 防三层动态 `import()` 竞态，并跟踪清理 `sidebarRestoreTimer` 与 `currentStatus !== 'active'` 守卫。
  - **多账号路径归一化：** `AIStudioAdapter.isSupported()` 改为解析 `pathname` 剥离可选 `/u/\d+` 前缀与尾斜杠后精确匹配 `/`、`/app`、`/apps`、`/prompts`，修复 `/u/0/prompts/...`、`/u/1/prompts/...`、`/u/1/app/...` 等多账号页面 SPA 跳转后失效问题。
- **自动化回归覆盖：**
  - 新增 6 个单元测试套件（`mcpResultSanitizer.test.ts`、`resultAttachments.test.ts`、`resultAttachmentAuthority.test.ts`、`imageAttachmentBatch.test.ts`、`dragDropListener.test.ts`、`functionResultAttachmentGuard.test.ts`，`pnpm test:unit` 增至 260 通过 / 0 失败 / 1 跳过）；新增无头 Chrome DOM 套件 `scripts/dom-tests/mcp-image-attachments.test.ts`（31 项，接入默认 `pnpm test:dom`），并在 `scripts/dom-tests/aistudio.test.ts` 新增 9 项 Issue #19 回归用例（全量 11 套 DOM 套件共 285/285 通过）。

### v0.3.4（2026-12-19）

- **Gemini 新版单行胶囊 UI（React + Lexical）双架构兼容（Issue #11）：**
  - **纯函数 DOM 与编辑器边界模块（`geminiDom.ts`、`geminiEditor.ts`）：** 新增零依赖的 `pages/content/src/render_prescript/src/provenance/geminiDom.ts`，统一旧版 Angular（`<user-query>`、`<model-response>`、`div.query-content`）与新版 React/Base UI 胶囊页（`section[data-test-id="user-query"]`、`section[data-test-id="model-response"]`、`div[data-testid="user-prompt-content"]`、`div[data-testid="user-prompt-bubble"]`、`data-model-response-turn-id`）的选择器与消息身份提取（`collectGeminiModelResponseIds()`、`isInsideGeminiUserMessage()`）；新增 `pages/content/src/render_prescript/src/provenance/geminiEditor.ts`，按编辑器类型一次性选定写入策略（`lexical-paste` / `quill-block` / `native-value` / `plain-contenteditable`），以 `WeakMap` 跟踪未落定 Lexical 粘贴避免重试双贴与跨会话泄漏，`trimEdgeNewlines()` / `matchesExpectedAppendedDraft()` 保留内部空白与缩进以便真实改稿中止发送，并在清空后验证 Lexical 协调不会回滚旧草稿。
  - **胶囊输入区按钮注入、芯片栏布局与自适应落地等待：** 在 `geminiControls.ts` 中新增 `isGeminiLexicalEditor()`、`isGeminiCapsuleComposer()` 与 `findGeminiCapsuleButtonInsertionPoint()`，配合 `gemini.adapter.ts` 与 `input-chips.ts` 将新版 32px MCP 按钮内联挂载至左侧 `+` 同列、将芯片栏叠放在三列 Grid 输入框上方。针对 Task 模式下多芯片长文本粘贴（如 ~181 行 / 3.1k 字符）曾触发的 `insertText returned false`，新增 `computeCapsuleChipFlushReconcileTimeoutMs()`（450–1800 ms，按行数与字符数线性计算，维持 15 ms 轮询且不改动 240 ms 公共默认值）与零正文泄漏的结构化诊断 `classifyLexicalMismatch()`，并仅在胶囊 chip flush 路径显式透传。
  - **轮次门禁、简写自愈与 React 安全非破坏性结果折叠：** 将统一选择器接入 `geminiTurnGate.ts`、用户气泡防误执行守卫、`geminiShorthandRecovery.ts`、`gemini-shorthand-recovery.service.ts`、`functionBlock.ts`、`components.ts`、`automation.service.ts` 与消息计数；在 `functionResult.ts` 与 `functionResultObserver.ts` 中为新版 `div[data-testid="user-prompt-content"]` 实现 React 安全非破坏性兄弟挂载折叠及变更作用域观察生命周期，正确处理空壳晚到内容、前后用户正文保留、块间阅读顺序保护以及重挂载/孤儿节点清理。
- **双架构 DOM 回归覆盖：**
  - 新增 `scripts/dom-tests/gemini-capsule-compat.test.ts`（59 项旧版 Angular/Quill + 新版 React/Lexical 双 DOM 行为用例，含自适应等待上限与脱敏诊断校验），接入 `scripts/dom-tests/run.mjs` 默认 `pnpm test:dom`（10 套共 245 项），并同步更新 `docs/testing.md`。

### v0.3.3（2026-12-16）

- **三层共享 JSONL 记录读取与协议加固（Issue #16，全宿主生效）：**
  - **Layer 1 · 纯函数记录读取器（`pages/content/src/render_prescript/src/parser/jsonRecordReader.ts`）**：新增零依赖、零 DOM 的顶层 `{...}` 扫描器（`readJsonObjectRecords()`、`parseJsonObjectLenient()`、`stripTrailingCommasOutsideStrings()`），统一支持紧凑单行、换行分隔与多行展开对象/数组（含 `"value": [\n  {...}\n]}`），严格遵循字符串引号与转义语义。严格 `JSON.parse` 优先，仅在失败后于双引号字符串外做限定单尾逗号修复（显式拒收 JSON5 注释、单引号及 `[1,,]` / `[,]` 双/空逗号），原样返回 `records`（`raw`/`parsed`/`error`/`repairedTrailingComma`）、`trailingFragment`、`hasUnexpectedText` 与 `leadingText`，绝不静默丢弃杂文本。
  - **Layer 2 · 协议层（`jsonFunctionParser.ts` + `components.ts` 去重）**：将 `normalizeJSONLines()`、`splitJSONFunctionSegments()`、`analyzeJSONSegment()`、`containsJSONFunctionCalls()`、`extractJSONFunctionInfo()`、`extractJSONParameters()` 与 `isJSONFunctionStreaming()` 统一收口到 Layer 1（移除不感知字符串的 `reconstructJSONObjects()`）。`extractJSONParameters()` 保留跨行与尾逗号参数的原生 `Array` / `Object` / 标量类型，同时保留 Pass 2 正则兜底仅作用于解析失败记录（如未转义正则反斜杠）与流式残片；`extractJSONObjects()` 同步接入尾逗号安全兜底，保证「查看原文」完整保留 `items`。新增 `stripProtocolBlockWrappers()`（收紧 `stripLocalizedPartialPrefix()` 禁字符集为 `/[;=()\[\]"\',`]/`，仅剥离块首受限 UI/语言前缀与块尾可选 `` ``` ``），移除 `containsJSONFunctionCalls()` Priority 4 的盲目 `extractJSONObjects()` 抽壳，并在 `containsJSONFunctionCalls()`、`normalizeJSONLines()` / `splitJSONFunctionSegments()` 中统一按 `read.hasUnexpectedText` 拒收顶层 JSON 数组与包裹 `function_call_start` 示例的 JS/TS 代码块。`components.ts` 的 `addExecuteButton()`（`call_id`）与 `extractFunctionName()` 两处手写 `split('\n')` 改为复用 `extractJSONFunctionInfo()`。
- **Layer 3 · Gemini 伪 JSONL 格式漂移自愈与多块重扫修复（仅 Gemini）：**
  - 扩展 `pages/content/src/render_prescript/src/recovery/geminiShorthandRecovery.ts` 消费 `readJsonObjectRecords()` 的严格整块结果（要求 `records.length > 0 && !hasUnexpectedText && trailingFragment === null && 全部解析成功`），明确区分流式未闭合 JSON 残片（拒收）与结构闭合但仅缺 `function_call_end` 的 `type: "function_call"` + `parameter` / `description` / 可选 `function_call_end` 序列（生成结束后识别为 0 执行漂移；混入 `function_call_start`、头对象携带 `args` 等额外键或未知 `type` 一律拒收）。
  - 新增 `resolveDriftToolMatch()`：精确工具名优先；裸名后缀推断仅在命名空间分隔符边界（`.`、`:`、`/`、`__`）匹配当前已启用目录中的唯一项，且限定于强协议漂移（`tool_call` 或带 `parameter` / `description` / `function_call_end` 后续记录的 `function_call`，排除 2 键裸简写与单行裸名 `function_call`）。
  - 在 `scanGeminiShorthandRecovery()` 中将提示条去重（`handledResponses`）与自动恢复重评估解耦，解决同回复多漂移块时第 1 块建完提示条后第 2 块流完不再评估自动恢复的早退缺口；在 `maybeRequestAutomaticRetry()` 中将 `getGeminiToolResultSent`、`autoAttemptToken`、`canAutoRecover`、`trustedSendMatches` 等 O(1) 守卫提前到 `isGeminiShorthandOnlyResponse()` 之前，避免持久提示条重扫时重复 `cloneNode(true)`。
  - 仅原地更新共享预过滤 `mightBeGeminiShorthandText()`；`mutationObserver.ts`、`automation.service.ts`、`gemini-shorthand-recovery.service.ts`、`geminiRecoveryBudget.ts`、`unknownToolPolicy.ts`、各宿主 `turnGate`、`mcp-client.ts`、`tool.store.ts`、`instructionGeneratorCompact.ts`、`chrome-extension/src/` 与 `packages/shared/` 全程保持零改动。
- **回归测试覆盖与 README 更新：**
  - 新增 `jsonRecordReader.test.ts`（5 项，接入 `package.json` `test:unit`），扩展 `jsonFunctionParser.test.ts`（15 项，覆盖 Issue #16 无/有尾逗号跨行数组、多行对象与调用头、Priority 3/4 顶层 JSON 数组与 JS/TS 代码块负向及 Markdown/本地化前缀）、`geminiShorthandRecovery.test.ts`（8 项，覆盖伪 JSONL 漂移与 `resolveDriftToolMatch()`）、`scripts/dom-tests/gemini.test.ts`（104 项，覆盖 Issue #16 端到端、双块裸名漂移、多块早退重扫、手动可信点击及禁用/重名负向）以及 `scripts/dom-tests/aistudio.test.ts`（23 项，覆盖 Issue #16 Playground 端到端与 `function_call` 负向）。
  - 在 `README.md` / `README.zh-CN.md` 补充中英双语「和 Gemini Agent 的定位对比」表格，并优化英文默认 `README.md` 首屏居中双语入口。

### v0.3.2（2026-12-15）

- **未知工具本地零 RPC 自愈、原子 `tools/list` 翻页与三端可信手动「运行」（Plan B）：**
  - **原子 `tools/list` 翻页**：新增 `chrome-extension/src/mcpclient/plugins/listAllTools.ts`（`MAX_TOOLS_LIST_PAGES = 100`），接入 `SSEPlugin`、`StreamableHttpPlugin`、`WebSocketPlugin`。先原子收集全部页再发布，缺 `tools` 数组、非字符串 `nextCursor`、重复游标或超页均整体抛错，绝不发布半截列表；保持后台协议（`background/index.ts`、`McpClient.ts`、`packages/shared/`）与 `geminiRecoveryBudget.ts` 零改动。
  - **目录信任 fail-closed 与心跳防误取消**：更新 `pages/content/src/utils/storage.ts`（`readToolEnablementStorage()` 区分读取失败与空记录）、`pages/content/src/stores/tool.store.ts`（`catalogListVerified` 默认 fail-closed 为 `false`、新增 `enablementLoadedOk`/`isRefreshingCatalog`/`catalogRevision`、`setAvailableTools()` 不再同步清空 `enabledTools` 消除周期刷新导致的误取消、加载中单工具开关暂存合并）、`pages/content/src/core/mcp-client.ts`（按 `inFlightToolsRevision` 约束单飞复用并丢弃过期响应、断连/切服即时撤销验证资格、提供 `createLocalUnknownToolError()`），并移除 `pages/content/src/hooks/useMcpCommunication.ts` 重复的 `toolActions.setAvailableTools()` 覆写，使 `McpClient` 成为目录验证状态的唯一写入源。
  - **零依赖策略模块与三宿主门禁**：新增 `pages/content/src/render_prescript/src/recovery/unknownToolPolicy.ts`，集中实现 6 态分类 `classifyToolCallEligibility()`、`isUnknownCatalogReady()`、按 `chainKey`/`roundKey`/`holderId` 管理的 2 轮预算（同回复多张未知卡合批算 1 轮，仅新用户提问或非元真工具成功后通过 `captureUnknownRecoveryProgress()` 重置）及区分 `mode: 'auto' | 'manual'` 的一次性私有 `WeakMap` 交付凭据；接入 `aistudioTurnGate.ts`、`aistudioAppsTurnGate.ts`（50ms `'adapter-echo'` 抑制与 `autoExecute === true` fail-closed）、`aistudio-apps.ts`、`geminiTurnGate.ts`、`functionBlock.ts`、`components.ts` 与 `automation.service.ts`。进入 `localUnknownMode` 后物理不可落入 `mcpClient.callTool()`；禁用真工具、`browser_*`、`Disable All`、未验证目录、历史卡与合成 `.click()` 严格 0 RPC / 0 回传，ChatGPT 保持既有行为不受三宿主门禁影响。
  - **三端可信手动「运行」与原生搜索专属处理**：严格校验 `event?.isTrusted === true`，在 Playground / Build Apps / Gemini 三端（含关闭 `Auto Execute`、开启 `Auto Insert` + `Auto Submit` 的半自动模式）经 `mode: 'manual'` 凭据零 RPC 回传 1 次且不消耗/不重置 2 轮自动预算；不合格非可信点击在 `components.ts` 产生任何取消副作用前直接拦截。更新 `metaTools.ts`（导出 `isNativeHostSearchToolName()`、仅列已启用工具、对 `google:search` 等输出原生搜索专属纠偏文案并优化通用兜底文案）及 `instructionGeneratorCompact.ts`（在 Gemini `< 3070` 预算内加入禁止将原生搜索包入 `jsonl` 规则：未开 RTK 时 Gemini 2,844 字符、AI Studio 2,622 字符）；`mcp-client.ts` 对命中的原生搜索报错不附加 `toolErrorMeta`，避免 Gemini 为 `google:search` 冗余重插完整指令或提前消耗 1 次补发额度，同时保留后续真实未知 MCP 工具的完整指令自愈。
- **三态流式检测、误判加载卡回滚与 Gemini 格式漂移自愈扩展：**
  - 升级 `jsonFunctionParser.ts` 与 `functionParser.ts` 为三态检测（`confirmed_mcp` / `pending` / `not_mcp`，仅顶层 `type: "function_call_start"` 确认建卡），消除普通 `{"type": ...}` JSON 与 `{"type": "tool_call"}` 漂移触发转圈 `unknown` 假卡片的问题。
  - 在 `functionBlock.ts`、`streamObserver.ts` 与 `mutationObserver.ts` 中新增 `mcp:rollback-loading-block` 误判回滚并防止宿主重绘瞬时空文本误删活跃卡片；在 `stalledStreamHandler.ts` 与 `components.ts`（`addRawXmlToggle(..., preserveRaw)`）中将 `.raw-toggle` 挂载到 `.stalled-indicator` 内，使截断 MCP 流卡片零执行且可查看残缺原文、流恢复后自动清理。
  - 扩展 `geminiShorthandRecovery.ts` 为支持多对象的字符串感知解析器（`parseGeminiShorthandBlock()`），覆盖 `tool` + `args`/`arguments`/`params`/`parameters`、`name` + `args`/`arguments` 以及 `type: "tool_call"`（可选字符串/数字 `id`），并导出单一真源前置过滤 `mightBeGeminiShorthandText()` 给 `mutationObserver.ts` 复用；在 `isGeminiShorthandOnlyResponse()` 非正文剔除列表中补充 `[data-test-id="status-footer"]`、`[data-test-id="status-container"][role="status"]`、`model-thoughts` 与 `[data-test-id*="thought" i]`，并继续对含禁用/未知工具的同回复阻止自动恢复、绝不直接执行裸 JSON。
- **扩展 UI / 混合工具闭环 / Windows 启动脚本自动化覆盖与默认英文 README：**
  - 新增 `scripts/dom-tests/available-tools.test.tsx`（10）、`instruction-manager.test.tsx`（6）、`hybrid-closed-loop.test.ts`（1）、`scripts/hybrid-tools/hybrid-tools.test.ts`、`scripts/webcodex/start-mcp-webcodex.windows.test.mjs`（10，含 `child-process-capture.mjs`）、`toolsListPagination.test.ts`（22）、`unknownToolPolicy.test.ts`（5）、`toolStoreUnknownCatalog.test.ts`（5）与 `geminiShorthandRecovery.test.ts`（5）；规范化 `generate-third-party-notices.test.ts` Windows CRLF 换行；在 `.github/workflows/release-zip.yml` 新增 `windows-launcher-verify` 门禁并在 `scripts/dom-tests/run.mjs` 补充 `__simTrusted` `onclick` 垫片。
  - 将仓库默认首页 `README.md` 切换为英文，中文版迁移至 `README.zh-CN.md` 并同步更新全部根目录文档与 `docs/testing.md` 跨文档链接。

### v0.3.1（2026-12-11）

- **Compact 工具分区重构（Issue #13）：** `partitionToolsForCompactIndex()` 以“专用核心 + 普通工具”的投影核心总量 25 为预算：≤25 时普通工具全部直出；>25 时按服务器前缀排序轮转分配普通槽位，并在每组内按写入/搜索/执行/读取/其他操作轮转、组内按名称排序，保证确定性并避免读取变体挤占写入/编辑/搜索。WebCodex 与 Browser 的延迟工具均不计入普通预算；`DeferredToolGroup.fullNames` 暴露完整工具名。WebCodex 仅在工具数 >5 时走专用路径；无白名单匹配时用同一操作多样性排序回退 5 个工具；≤5 的 WebCodex 子集按普通工具分配。`camelCase` 名称（如 `writeFile`/`searchFiles`）先按下划线边界归一化再分类，`snake_case` 行为不变。提醒在因字符预算省略核心名时使用 `omitted for length; still in initial prompt`，不混入真实延迟计数，并保留 `Bare tool_lookup/get_tool_schema for optional params`。
- **Tools 面板 Compact 可见性：** `AvailableTools.tsx` 仅在 Compact 模式且非刷新/非加载、直出+延迟计数 >0 时显示摘要；按完整工具名匹配已启用延迟工具并显示 `延迟` / `Deferred` 角标，说明其仍启用、可按需加载。行布局为图标/复选框 `shrink-0`、名称 `min-w-0 truncate`、角标 `ml-auto shrink-0 whitespace-nowrap`。
- **WebCodex 提示词与命名空间隔离修复：** 明确 PowerShell 单引号 here-string（顶格 `'@`）写文件或管道执行；新增 `readRunShellDefaultTimeoutSecs()` / `hasShortRunShellTimeout()`，仅在 `run_shell` 默认超时 ≤60s 时动态追加 `timeout_secs` 提示（`v0.5.1` 600s 零额外开销）；抽取 `hasExplicitWebCodexNamespace()` 并在 `webcodexInstructions.ts`、`rtkInstructions.ts` 与 `instructionGeneratorCompact.ts` 中统一阻断显式 WebCodex 命名空间下的无前缀误回退，同时要求无前缀回退必须具备真实 WebCodex 工具签名。

### v0.3.0（2026-12-10）

- **Linux 独立 WebCodex 启动脚本与平台隔离：**
  - 新增 `scripts/webcodex/start-mcp-webcodex-linux.mjs`（与 Windows / macOS 共用的 `scripts/webcodex/start-mcp-webcodex.mjs` 完全隔离；在非 Linux 平台上显式报错退出并指引使用共享入口）。
  - 遵循 XDG 目录约定（`$XDG_CONFIG_HOME`、`$XDG_DATA_HOME`、`$XDG_STATE_HOME`），默认以 `0o600` 权限写入代理配置；端口探测依次检查显式环境变量、配置文件、`lsof` 与 `ss -ltnp`（`parseSsListeners()` / `selectSsPort()` 兼容 `127.0.0.1`、`[::1]`、`0.0.0.0`、`[::]`、`*` 等监听地址并优先选择回环地址）。
  - 通过 `systemd --user` 管理无界面服务（`mcp-superassistant-webcodex.service`）与仅 Proxy 服务（`mcp-superassistant-proxy.service`）：`buildLinuxPathEnv()` 默认包含 `~/.local/bin` 便于 `run_shell` 调用 RTK，`buildLinuxSystemdUnit()` 对参数与环境变量做 systemd 转义，`systemdInstallCommands()` 依次执行 `daemon-reload`、`enable` 与 `restart`，确保重复安装立即应用新环境配置而非沿用旧进程。
  - 新增单元测试 `scripts/webcodex/start-mcp-webcodex.linux.test.mjs` 与双语指南 [WEBCODEX_LINUX.md](WEBCODEX_LINUX.md) / [WEBCODEX_LINUX.en.md](WEBCODEX_LINUX.en.md)。
- **Linux 打包扩展验收工具与双端 CI 门禁：**
  - 新增 `scripts/linux-extension-test/run.mjs`、`mcp-sse-server.mjs` 与 `mcp-sse-server.test.mjs`（在 `package.json` 中注册 `test:linux-extension` 并将两份新单测纳入 `test:unit`）：`extractZipToEmptyDir()` 解压发布 `.zip` 并校验路径穿越，`extensionIdForPath()` / `waitForLoadedExtension()` 按解压目录或 manifest key 对应的 Chromium 扩展 ID 精确定位目标扩展（避免浏览器存在其他扩展时误选），经由 CDP 驱动真实 Chrome 加载扩展并连接本地 SSE MCP 服务（CORS 允许 `Mcp-Protocol-Version`，统计握手、`tools/list` 与只读 `search_test_files` / `read_test_file` 调用，隔离校验随机正文标记）。
  - 更新 `scripts/dom-tests/run.mjs`：在 Linux CI、`CHROME_NO_SANDBOX=1` 或 root 环境下自动附加 `--no-sandbox`、`--disable-setuid-sandbox`、`--disable-dev-shm-usage`，打印 Chrome 路径，并在无头 Chrome 未上报测试结果即退出时及时报错并附带 stderr 尾日志。
  - 更新 `.github/workflows/release-zip.yml`：新增 `ubuntu-verify` 任务（`ubuntu-24.04` 下载 Stable `linux64` Chrome for Testing，执行 `pnpm build`、`pnpm type-check`、`pnpm test:unit`、`CHROME_NO_SANDBOX=1 pnpm test:dom`，并下载 `macos-verify` 产出的同一份 `.zip` 运行 `pnpm test:linux-extension`）；`publish-release` 改为同时依赖 `macos-verify` 与 `ubuntu-verify`。
  - 本次未改动扩展生产运行时的自动执行、插入、发送或轮次识别代码。

### v0.2.9（2026-12-08）

- **分层 MCP 工具调用超时（120s）、定向 MV3 IPC 重试与防误判断连：**
  - 新增 `packages/shared/lib/mcpToolTimeout.ts`（经 `packages/shared/index.mts` 导出），建立由内向外严格递增的超时预算：`MCP_TOOL_CALL_TIMEOUT_MS = 120_000`（SDK `callTool`）+ `MCP_HEALTH_PING_TIMEOUT_MS = 8_000`（出错后 `ping` 探活）< `MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS = 133_000`（content ↔ background IPC 桥接）< `MCP_TOOL_CALL_SETTLE_TIMEOUT_MS = 138_000`（`functionBlock.ts` 串行队列 `waitForSettled` 兜底）。
  - 更新 `chrome-extension/src/mcpclient/config/defaults.ts`、`types/config.ts`、`core/McpClient.ts` 及 `plugins/{sse/SSEPlugin,streamable-http/StreamableHttpPlugin,websocket/WebSocketPlugin}.ts`：将各传输插件默认 `readTimeout` 与 `GLOBAL_DEFAULTS.timeout` 统一对齐至 `MCP_TOOL_CALL_TIMEOUT_MS`，并在 `client.callTool({ name, arguments }, undefined, { timeout })` 中显式透传超时（覆盖 `@modelcontextprotocol/sdk` 默认的 60 秒）；`McpClient.isHealthy()` 使用 `MCP_HEALTH_PING_TIMEOUT_MS` 做出错后探活。
  - 更新 `pages/content/src/core/context-bridge.ts` 与 `pages/content/src/core/mcp-client.ts`：引入结构化 `ContextBridgeError`（`bridgeErrorKind`: `'timeout' | 'ipc_undelivered' | 'ipc_error' | 'response_error'`）、`SendMessageOptions.shouldRetry` 谓词及 `isUndeliveredIpcError()`（仅匹配 `could not establish connection` / `receiving end does not exist`），并在 `retries: 0` 时原样保留底层错误与 `toolErrorMeta`、在重初始化时清理旧 `healthCheckInterval`；`mcp-client.ts` 的 `callTool()` 改用 `MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS` 且仅在 `isUndeliveredIpcError`（MV3 Service Worker 冷启动未就绪）时最多重试 1 次，彻底消除旧版 30 秒 IPC 超时后重复向服务端派发慢命令的问题；`isConnectionError()` 显式排除 `MCP error -32001`、HTTP `400`、`isRecoverableToolErrorMeta()` 与桥接 `timeout`/`ipc_error`，避免单次慢调用超时误将扩展置为断连。
  - 新增 `pages/content/src/render_prescript/src/renderer/toolCallError.ts`（接入 `components.ts` 与 `functionHistory.ts`）：统一 `formatToolCallError(error, toolName, elapsedMs)`，在继续原样保留结构化 MCP / JSON-RPC / `Expected input_schema` / `Unknown tool` 错误的前提下，对 `-32001` 及普通超时输出工具名、实际等待秒数及“工具可能仍在运行，重试前请先检查状态或输出”的提示。
- **防 `<system>` / 引用关闭标签误折叠与 Gemini 指令/提醒气泡去重修复：**
  - 更新 `pages/content/src/render_prescript/src/renderer/functionResult.ts` 与 `pages/content/src/services/input-chips.ts`：用显式正则 `SUPERASSISTANT_SYSTEM_CONTEXT_RE`、`SUPERASSISTANT_REMINDER_RE` 与 `SYSTEM_MESSAGE_SPLIT_RE` 替代松散的 `<system>`/`</system>` 子串匹配，并新增 `stripFunctionResultSpan()`（先剥离首个 `<function_result>` 到末尾 `</function_result>` 之间的工具输出区间再判别系统上下文，同时保证前置真实恢复指令仍可命中）与 `parseFunctionResults()`（每个顶层块匹配到下一个块起始前的最后一个 `</function_result>`，防止搜码输出里出现的字面 `</function_result>` 截断正文）；`input-chips.ts` 的 `labelFor()` 优先识别 `<function_result>` 且要求命中真实 SuperAssistant 指令头。
  - 针对 Gemini 纯 MCP Instructions / MCP Reminder 用户气泡（`div.query-content`）：`renderFunctionResult()` 扩展至对 `SUPERASSISTANT_SYSTEM_CONTEXT_RE` / `SUPERASSISTANT_REMINDER_RE` 气泡同样执行 `readGeminiResultText()`，`readGeminiResultText()` 在可见段落命中指令/提醒头时过滤 `.screen-reader-user-query-label`（消除重复的 `你说 ...` / `You said ...` 前缀）并还原 `<p class="query-text-line">` 段落换行；`renderSystemMessageBox()` 改为用 `/\r?\n[ \t]*---+[ \t]*(?:\r?\n|$)/g` 切分用户正文与折叠区，剔除残留的独立 `---` 分隔线。
- **Gemini 多语言 Send/Stop 控件识别、严格输入框作用域与多段草稿保留：**
  - 新增共享模块 `pages/content/src/render_prescript/src/provenance/geminiControls.ts` 并由 `pages/content/src/plugins/adapters/gemini.adapter.ts` 与 `pages/content/src/render_prescript/src/provenance/geminiTurnGate.ts` 共同复用：
    - 优先通过 Material 图标元数据（`fonticon`、`data-mat-icon-name`、`svgicon`、`mat-icon` 连字名）、结构槽位（`.stop-icon`、`.send-button-icon`、`.send-button-container`）及多语言（EN/ZH/JA/KO/FR/DE/ES/PT/IT/RU）标签识别发送/停止/非发送按钮（麦克风、语音、上传、工具菜单等），并在 `geminiTurnGate.ts` 的属性观察列表中补充 `fonticon` 与 `data-mat-icon-name`。
    - 统一 `findGeminiChatInputElement()`、`resolveGeminiComposerRoot()`、`resolveActiveGeminiComposer()`、`isInsideGeminiComposer()` 与 `isGeminiComposerEditorTarget()`，将 Send / Stop 判定严格限定在当前活动输入容器内并排除弹窗、浮层、导航、侧栏及对话气泡（`NON_COMPOSER_CHROME_SELECTOR`），防止侧栏暂停图标或弹窗发送图标误触发流式自动执行或劫持提交。
    - 新增 `readEditableText()` 保留 Quill `<p>` 与 `<p><br></p>` 多段草稿换行（接入 `GeminiAdapter.readDraft()` 与 `InputChipManager.readNativeDraft()` / `restoreChipsIfPayloadLost()` 并统一 `\r\n`）；更新 `GeminiAdapter.insertText()`，向已有文本的块级编辑器追加内容时复用末尾空 `<p><br></p>` 或在末尾新建 `<p>`，避免把芯片插进第一段和第二段之间。
- **单测与无头 Chrome DOM 回归覆盖：**
  - 新增单元测试 `chrome-extension/src/mcpclient/toolCallTimeout.test.ts` 与 `pages/content/src/core/contextBridgeRetry.test.ts`（接入 `package.json` `test:unit`，单测总计 `140/140` 通过）；扩展 `scripts/dom-tests/mcp-error-propagation.test.ts`（`3 → 10` 项）与 `scripts/dom-tests/gemini.test.ts`（`80 → 87` 项，覆盖 `<system>` 不误折叠、多语言 Send/Stop、严格输入容器作用域、多段草稿追加以及 Gemini 指令/提醒气泡去重与换行还原；全部 6 个 DOM 套件 `144/144` 通过）；同步更新 `docs/testing.md` 单次超时回归用例描述。

### v0.2.8（2026-12-07）

- **可信 MCP 工具错误分类与端到端传播（含 HTTP 400 / `-32602`）：**
  - 新增 `packages/shared/lib/mcpToolError.ts`（经 `packages/shared/index.mts` 导出）与 `chrome-extension/src/background/tool-call-error.ts`：定义 `McpToolErrorMeta`（`unknown_tool` / `invalid_params` / `other`），`classifyThrownToolError()` 仅在真实工具调用异常边界分类直抛的 JSON-RPC `-32602` 或显式 SDK `Streamable HTTP error:` 路径上的 HTTP `400`（严格 `JSON.parse` 完整外层 JSON-RPC `2.0` 错误对象的整数 `error.code === -32602`，拒绝正则模糊匹配、业务 `isError`、stdout/stderr 与模型文本）；`attachRemoteToolCallErrorMeta()` 仅对远端 `mcp:call-tool` 挂载元数据，显式排除本地 `browser_*` 工具。
  - `chrome-extension/src/background/index.ts`、`pages/content/src/types/messages.ts`、`pages/content/src/core/context-bridge.ts`、`pages/content/src/core/mcp-client.ts`、`pages/content/src/render_prescript/src/renderer/components.ts` 与 `pages/content/src/render_prescript/src/recovery/geminiRecoveryAuthority.ts`：沿 `ResponseMessage.errorMeta` → `ContextBridge`（`isNonRetryableError()` 对 `isRecoverableToolErrorMeta` 直接跳过冗余传输重试）→ `McpClient.callTool()`（本地未知工具拦截挂 `buildLocalUnknownToolErrorMeta()`，schema-on-error 拼接后保留同一 `toolErrorMeta`）→ `components.ts` 传递，并通过包内私有 `WeakMap`（`recordGeminiRecoveryFailure()` / `takeGeminiRecoveryAuthority()`，按 `mcp:tool-execution-complete` 的精确 `detail` 对象引用授权）防页面脚本读取或伪造。
- **Gemini 完整指令自愈、裸 JSON 简写检测与防循环门控：**
  - 新增 `pages/content/src/services/gemini-shorthand-recovery.service.ts` 与 `pages/content/src/render_prescript/src/recovery/{geminiShorthandRecovery,geminiRecoveryBudget,geminiRecoveryBridge}.ts`，联动 `automation.service.ts`、`input-chips.ts`、`geminiTurnGate.ts`、`gemini.adapter.ts`、`plugin-types.ts`、`mutationObserver.ts`、`website_specific_instruction/gemini.ts`、`instructionGeneratorCompact.ts` 及 `packages/shared/lib/i18n/locales/{en,zh-CN}.ts`：
    - `AutomationService.maybeInsertGeminiRecoveryInstructions()` 消费私有 `WeakMap` 授权，在 Gemini 全自动开启、草稿为空且预算可用时，通过 `resolveGeminiRecoveryInstructions()` 复用当前真实 Insert 指令并附加 `GEMINI_RECOVERY_NOTE_TEXT`，以去重键 `chipKey: 'gemini-recovery-instructions'` 插入芯片随错误结果一并回传（失败时清理半截芯片，跨会话由 `input-chips.ts` 按键隔离清理）。
    - `scanGeminiShorthandRecovery()`（挂接在 `mutationObserver.ts`）作为独立于 400 / 参数报错的入口，识别当前非历史回复中直接出现的 `{"tool": "...", "args": {...}}` 裸 JSON 块（`parseGeminiShorthand()`），绝不直接执行；只要命中已知工具即刻挂载行内提示条（`shorthand.detected` / `shorthand.retry`，不要求之前发生过报错或工具调用），并在全自动开启、整条回复仅含已启用工具的简写块且紧随可信工具结果发送（`markGeminiToolResultSent()` / `getGeminiToolResultSent()`，不区分上次结果成功或失败）后，通过包内模块回调（`geminiRecoveryBridge.ts`，不走公开 DOM 事件）自动补发一次完整指令。
    - `geminiRecoveryBudget.ts` 将每条失败链限制为最多 1 次自动完整指令恢复，仅在真实非元工具调用成功（`noteGeminiRecoveryProgress()`，排除 `result.isError === true`）或用户新发消息（`submissionKind: 'user' | 'tool-result' | 'recovery'`，1500 ms 抑制合成点击回声）时重置；自动恢复不可用时，由 `showGeminiRecoveryManualEntry()` 将单次手动按钮（`recovery.manualHint` / `recovery.manualFullInstructions`）锚定到实际报错卡片。
  - 更新 Gemini Full / Compact 提示词禁止在 `<function_result>` 后输出裸 `{"tool", "args"}`；新增单元测试 `chrome-extension/src/background/tool-call-error.test.ts` 与 `chrome-extension/src/mcpclient/toolErrorMeta.test.ts`（接入 `package.json` `test:unit`），新增 DOM 集成套件 `scripts/dom-tests/mcp-error-propagation.test.ts`（接入 `scripts/dom-tests/run.mjs`，单套件超时提升至 `600000` ms），并扩展 `scripts/dom-tests/gemini.test.ts`。
- **Windows WebCodex 启动脚本空路径修复与双语指南更新：**
  - 根因：`scripts/webcodex/start-mcp-webcodex.mjs` 在 Windows `--install-headless` 与 `--install-proxy` 的 JS 模板字符串中将路径变量误写为 `$rt` / `$nd` / `$sc`（漏写 `${}`），进入 PowerShell 外层双引号 `-Argument` 后被当成未定义变量展开为空串（`& '' ''`），导致计划任务每次启动即失败（`State: Ready`、`LastTaskResult: 1`）。
  - 修复：用 `psLiteral()`（同时转义 ASCII 与 PowerShell 5.1 弯单引号 `\u2018`–`\u201b`）+ `buildWinTaskArgument()`（UTF-16LE Base64 `-EncodedCommand` 并在 `--dry-run` 输出明文 payload 预览）替代 `-Command` 拼接；将全部 Windows `*-ScheduledTask` 命令显式限定根目录 `WIN_TASK_PATH = '\\'`（`-TaskPath '\'`），避免影响其他任务文件夹中的同名任务；在 `installHeadless` / `installProxyOnly` 进入 `syncConfig()` 写配置前调用 `queryWinRootTaskStates()` / `checkWinActiveTasks()` 做只读预检（根目录 `McpSuperAssistantWebCodex` 或 `McpSuperAssistantProxy` 为 `Running` / `Queued` 时，正式安装直接报错中止以保护现有任务与代理配置，`--dry-run` 列出冲突任务后继续预览并返回 `0`；仅忽略 `ObjectNotFound`，其他查询异常原样抛出）；`--uninstall` 仅在成功或任务原本不存在（`ObjectNotFound`）时 `exit 0`，查询/停止/注销失败返回非零；macOS `launchd` 分支与 plist 输出保持逐字节不变。
  - 同步更新 [WEBCODEX_WINDOWS.md](WEBCODEX_WINDOWS.md) 与 [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md)：区分 Desktop 窗口自启与 `WebCodex-user-*` 运行时自启任务，按迁移/切换模式明确需要停止的对象（点明安装器仅自动检查根目录 `\` 的 `McpSuperAssistantWebCodex` 与 `McpSuperAssistantProxy`，旧版 `WebCodexCLI` 需手动确认），明确 `--uninstall` 作用范围，并补充以 `& '' ''` 确诊并覆写修复坏任务的步骤。

### v0.2.7（2026-12-04）

- **自定义指令扩展级持久化与跨标签同步：** 新增共享契约 `packages/shared/lib/custom-instructions.ts` 与后台串行持有者 `chrome-extension/src/background/custom-instructions.ts`（在 `chrome-extension/src/background/index.ts` 注册 `custom-instructions:mutate` 消息路由），通过单一 `mutationQueue` 串行执行 `migrate` 与 `edit`，防止延迟到达的旧迁移覆盖其他标签页已确认的保存；内容侧 `pages/content/src/stores/customInstructionsStorage.ts` 改为先订阅 `chrome.storage.onChanged` 再发起启动迁移，并用 `localWriteRevision` 与 `remoteApplyRevision` 防止旧回包覆盖新写入；`useUIStore` 保留同步 `localStorage` 适配器以兼容 `SidebarManager.tsx`，但在写入页面 blob 时过滤自定义指令字段（未确认迁移前保留旧字段兜底，确认后只清理这两项）。
- **导入 / 导出与测试覆盖：** `InstructionManager.tsx` 底部新增导入/导出操作栏与中英文文案，导入前通过 `preflightCustomInstructionsImportFile` 在读取文件前拦截超限文件（纯文本 512 KiB、JSON 转义感知上限），导出使用 `createCustomInstructionsExportFile` 校验往返上限并将 Blob URL 释放延时设为 1000 ms；新增 `customInstructionsStorage.test.ts`、`customInstructionsStorePersistence.test.ts` 与基于 `esbuild` 双独立内容上下文的 `customInstructionsCrossContext.test.ts`。

### v0.2.6（2026-12-03）

- **开源合规打包与页内查看：** 新增 `packages/vite-config/lib/bundledModulesPlugin.ts`（在 `writeBundle` 阶段收集实际打入产物的直接/传递 JS 模块与 Tailwind Preflight CSS 资产并写入 `.turbo/bundled-modules/{background,content,options}.json`）与 `scripts/licenses/generate-third-party-notices.mjs`，在 `pnpm build`、`base-build` 及 `pnpm dev` 首轮种子构建（`CEB_DEV_SEED=true` / `IS_DEV_SEED`）的 `turbo build` 之后，将根目录 `LICENSE`、`LICENSE-UPSTREAM-MIT` 与生成的 `THIRD_PARTY_NOTICES.txt` 直接输出到 `dist/`（覆盖全部 22 个打包依赖，含 `tailwindcss@3.4.19` 完整 MIT 原文、`scripts/licenses/upstream-licenses/cfworker__json-schema@4.1.6.LICENSE` 原文及 `webextension-polyfill@0.12.0` 的 MPL-2.0 §3.2 源码链接）；选项页新增「关于与开源声明」卡片并支持页内展开 `<pre>` 阅读，避免无后缀许可证文件触发下载。
- **上游痕迹与遥测收敛：** 删除 `chrome-extension/public/Cover1.jpg`、`Cover2.png`、`Cover3.jpg`、`Cover4.jpg`、`Cover5.jpg`；移除 `UNINSTALL_URL` 与 `setUninstallUrl()`，改为在 service worker 启动及 `chrome.runtime.onInstalled`（install / update）调用 `chrome.runtime.setUninstallURL('')` 清除旧版本持久化的回访地址；`manifest.ts` 仅在 `CEB_GA_MEASUREMENT_ID` 与 `CEB_GA_API_SECRET` 同时存在时申请 `*://*.google-analytics.com/*`，选项页统计卡片也只在配置 PostHog 或 GA 时渲染；Chrome 构建不再写入 `browser_specific_settings` 与上游 `admin@mcpsuperassistant.ai`，Firefox 构建保留自有 `gecko.id`（`mcp-superassistant-g@andrewngcanton-gif.github.io`）与数据采集声明。
- **CI 校验：** `build-zip.yml` 在构建后检查 `dist/` 三个许可证文件非空、包含 `Saurabh Patel`、`MPL-2.0`、MPL 源码链接与完整许可证正文，并拒绝 `Cover*` 图片；`release-zip.yml` 在所有运行中直接检查最终 `.zip`（含 `node_modules/tailwindcss/LICENSE` 完整正文与防截断校验），打 tag 时额外校验包内 `manifest.json` 的 `version` / `version_name` 与源码标签链接。

### v0.2.5（2026-12-02）

- **Gemini 按轮次身份追踪与逻辑调用认领：**
  - `pages/content/src/render_prescript/src/provenance/geminiTurnGate.ts`、`pages/content/src/render_prescript/src/renderer/functionBlock.ts`、`components.ts`、`functionHistory.ts` 与 `pages/content/src/render_prescript/src/observer/mutationObserver.ts`：为当前确认回复分配稳定 `turnId` 并按「会话 + 轮次 + `call_id`」占位认领，不再让跨轮 `localStorage` 历史阻断新一轮复用相同命令与 `call_id: 1`（同时保留「上次运行 / 再次运行」面板）。
  - 针对复杂 DOM 变化补充防护：借助 `activeTurnSawStopClear` 防止 `Stop` 持续可见期间同回复重绘造成重复执行；在 `resolveTurnContainer()` / `collectTurnIds()` 向上收集外层稳定轮次容器 ID，并按单条调用 `[functionName, callId, 排序后参数]`（`blockSnapshotKeys()` / `matchesDisconnectedHistoricalSnapshot()`）精准区分旧卡分段重挂与连续相同提问（如「继续」）；建立 `pendingGeminiDeferredCards` 待唤醒队列在晚到的 `<user-query>` 或回复 ID 就绪后恢复调度；对显式 **Redo** 复用原 `<pre>` 节点通过 `mcp:gemini-reused-pre-mutated` 事件解绑旧卡并重新解析。
- **AI Studio Playground 晚到用户正文延后唤醒与手动 Run 抢占：**
  - `pages/content/src/render_prescript/src/provenance/aistudioTurnGate.ts`、`pages/content/src/render_prescript/src/renderer/functionBlock.ts`、`components.ts` 与 `functionHistory.ts`：为 `bindObserver` 开启 `characterData: true` 并借助 `touchesUserTurn` 过滤模型侧流式更新，在用户气泡文本后补齐时通过 `publishBindingSignal()` 唤醒 `pendingAistudioCards`（保持 fail-closed 边界）。当卡片尚未完成轮次绑定时若用户先点击 **Run** / **Run again**，经 `registerAistudioInvocation(..., card)` 占住 `autoClaims` 防止重绘或正文补齐后触发第二次执行，且不授予自动回传权限。
- **Gemini 结果气泡去重与流中断告警恢复清理：**
  - `pages/content/src/render_prescript/src/renderer/functionResult.ts`：新增 `readGeminiResultText()` 与 `isExplicitlyHidden()`，识别并过滤 Gemini 在 `.query-text > .screen-reader-user-query-label` 与显式隐藏镜像节点中重复包含的消息副本（兼容可见段落尚未渲染全的前缀态），同时完整保留正文中真实存在的多条相同 `<function_result>`。
  - `pages/content/src/render_prescript/src/observer/stalledStreamHandler.ts`、`streamObserver.ts` 与 `pages/content/src/render_prescript/src/renderer/functionBlock.ts`：当流式调用恢复输出并闭合时，通过 `mcp:function-call-completed` 文档事件精准清理对应卡片的 `.stalled-indicator` 横幅与 `function-stalled` 状态（保留仍在流式的兄弟分段警告），拦截已闭合卡片上迟到的 `stream-abruptly-ended` 事件，并在 `monitorNode` 收到新内容时恢复分段停滞检测定时器。
- **测试体系与指南纳入版本控制：**
  - `.gitignore`（放行 `docs/testing.md`）、`docs/testing.md`、`pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts`、`scripts/dom-tests/{gemini,aistudio,aistudio-apps}.test.ts` 与 `scripts/dom-tests/run.mjs`（单套件超时调整为 `240000` ms）：补齐 Full 指令流水线、Apps 前缀元工具与同名服务端工具隔离、60 秒合批边界及上述全部修复与反向对照回归（单元测试 `68/68`、无头 Chrome DOM 回归 `110/110`）。

### v0.2.4（2026-12-01）

- **按宿主容器实际背景亮度同步深/浅卡片主题：**
  - `pages/content/src/render_prescript/src/utils/themeDetector.ts`、`pages/content/src/render_prescript/src/renderer/functionBlock.ts` 与 `functionResult.ts`：重构 `applyThemeClass(element, hostReference)`，结合渲染目标宿主及祖先节点的实际背景色亮度判断深/浅表面，在工具调用卡片、工具结果卡片及 `system-message-container` 插入宿主前同步 `theme-dark` / `theme-light`，解决深色容器内低对比度问题。
- **带前缀元工具归一化、手动运行抢占与 Disable All 门控对齐：**
  - `pages/content/src/render_prescript/src/utils/metaToolNames.ts`、`pages/content/src/core/metaTools.ts`、`pages/content/src/core/mcp-client.ts`、`pages/content/src/services/automation.service.ts`、`pages/content/src/render_prescript/src/provenance/aistudioTurnGate.ts` 与 `aistudioAppsTurnGate.ts`：新增 `resolveMetaToolName()` / `isLocalMetaTool()`，在客户端识别 `webcodex.tool_lookup` 等误加前缀的元工具调用同时避免劫持服务器实际声明的同名工具；暴露 `__mcpAvailableToolNames`，在 `enabledTools.size === 0`（Disable All）时同时阻断元工具的自动执行与自动回传，并允许开启 `autoExecute` 时无需额外开启 `autoDiscovery` 即可自动执行元工具。
  - `pages/content/src/render_prescript/src/renderer/components.ts`、`functionBlock.ts` 与 `aistudioTurnGate.ts`：手动点击执行按钮时标记 `data-mcp-manual-executed="1"`、派发 `mcp:cancel-auto-execute` 取消已排队的 `scheduledAutoExecTimers` 定时器，并在 AI Studio 通过 `registerAistudioInvocation(..., 'manual')` 接管 `autoClaims`，防止手动运行后又被排队自动执行或 DOM 重挂载触发第二次调用。
- **WebCodex / RTK 提示词硬化（含复核修复）与回归测试：**
  - `pages/content/src/components/sidebar/Instructions/webcodexInstructions.ts`、`instructionGeneratorCompact.ts`、`rtkInstructions.ts` 与 `website_specific_instruction/gemini.ts`：在 Full、Compact 与 Reminder 三处统一引导「较长或含嵌套引号的读取/解析/编辑脚本优先用已启用的 `run_script`」；调用 `run_shell` 使用 `<<'EOF'` 时要求同次调用显式传 `shell: "bash"`，默认 PowerShell 终端省略 `shell` 并使用多行 here-string 管道传给 `python -`（移除按原样会报语法错误的单行示例）；恢复编辑后同次调用回读验证要求；`rtkInstructions.ts` 明确禁止用 `rtk` / `rtk err` 包裹 `pnpm build` 等耗时多包构建。
  - `pages/content/src/core/metaTools.test.ts`、`instructionGeneratorCompact.test.ts`、`scripts/dom-tests/gemini.test.ts` 与 `scripts/dom-tests/aistudio.test.ts`：补充前缀元工具、提示词组合与深色容器、手动 Run 抢占、Disable All 门控的单元测试与无头 Chrome DOM 回归测试。

### v0.2.3（2026-11-30）

- **多工具合批等待、防抢跑串行提交与多结果折叠展示：**
  - `pages/content/src/render_prescript/src/observer/mutationObserver.ts`：在 `renderFunctionCall()` 返回 `true` 后回读 `element.getAttribute('data-block-id')` 传入 `monitorNode()`，确保同代码块后续 `-s1`/`-s2` 分段卡片共享同一 `baseId` 的流式监听状态。
  - `pages/content/src/render_prescript/src/renderer/functionBlock.ts`：通过 `scheduledAutoExecBlocks` 与 `window.__mcpAutoExecScheduled` 覆盖 `autoExecuteDelay + 500` ms 的定时器空窗期，并在 `cleanupBlock()`、`clearBlockCache()` 与 `performanceCleanup` 时清理。
  - `pages/content/src/services/automation.service.ts` 与 `pages/content/src/plugins/adapters/gemini.adapter.ts`：新增 `submitBatchGeneration` 世代抢占、`activeSubmitPromise` 串行提交锁、`isGenerating()` 延迟与 `activeToolWork`（`running || pending || scheduled || inserting`）不受 60 秒被动 UI 超时旁路的硬门控；`GeminiAdapter.submitForm()` 在等待循环每次迭代校验 `canProceed()` 避免双双退出。
  - `pages/content/src/render_prescript/src/renderer/functionResult.ts`：对单条消息内多个 `<function_result>` 标签按回传顺序分段渲染并附带 `.call-id` 标签，展开卡片可完整查看全部工具输出。
- **全链路草稿保护：**
  - `pages/content/src/plugins/plugin-types.ts`、`pages/content/src/plugins/adapters/gemini.adapter.ts` 与 `pages/content/src/services/automation.service.ts`：新增 `ComposerSnapshot`、`captureComposerSnapshot()`、`getComposerChange()` 与一次性 `onFlushSnapshot`，在结果到达时捕获 `submitBatchComposerSnapshot`（且仅在 `autoSubmit` 开启时捕获并在 `finally` 清理孤立快照），并在 Stop 等待期、芯片 `flushBeforeSubmit` 的 300ms 稳定窗口及首轮 ID 迁移期间持续校验；检测到用户编辑后通过 `abortedEditedComposer` 锁定当前输入框，直至用户手动发送或清空草稿。
- **跨会话隔离、SPA 导航归因与首轮正式 ID 迁移：**
  - `pages/content/src/render_prescript/src/provenance/spaNavigation.ts` 与 `conversationRoute.ts`：跟踪 `history.pushState`/`replaceState`、`currententrychange`、Navigation API `traverse` 及 `onClickCapture` 宏观任务兜底，精准区分真实用户会话切换（含 `event.stopPropagation()`、可信点击微任务检查点、`A → B → A` `pushState` 往返、标题含 `Options`/`Settings` 的行内主按钮）与非导航操作（侧栏展开/收起开关、行内 `More options`/`Options`/`Actions menu` 菜单、被取消的链接、`target="_blank"` 链接与平台首轮正式 ID 分配）。
  - `pages/content/src/render_prescript/src/provenance/geminiTurnGate.ts`、`aistudioTurnGate.ts`、`aistudioAppsTurnGate.ts`、`chatgptTurnGate.ts` 及 `aistudio-apps.ts`、`chatgpt.adapter.ts`、`components.ts`、`functionHistory.ts`、`input-chips.ts`：在调用 `mcpClient.callTool()` 前即刻锁定 `executionOriginHref` 与 `executionSessionId`（`sessionGeneration`），跨会话/跨模式切换（含 Gemini、AI Studio Playground ↔ Apps、ChatGPT）时跳过自动交付、不写错历史记录并清理过期 `tool-result` 芯片；`aistudioAppsTurnGate.ts` 通过完整规范化提示变体匹配（支持 `<br>` 换行、字面 `<system>` 与折叠提醒卡片）保留本轮提示气泡并拒绝双向长度前缀误匹配。
- **单测与无头 Chrome DOM 回归覆盖：**
  - `package.json`、`pages/content/src/render_prescript/src/provenance/spaNavigation.test.ts`、`scripts/dom-tests/*`：新增 `spaNavigation.test.ts`（总单测 50 → 63）、新增 `gemini-navigation.test.ts`（2 项）与 `chatgpt.test.ts`（10 项）、扩展 `gemini.test.ts`（至 30 项）、`aistudio-apps.test.ts`（至 15 项）、`aistudio.test.ts`（至 12 项）与 `run.mjs`（代理 `history.pushState`/`replaceState` 与 `120000ms` 单套件超时），DOM 回归总计 69/69 通过。

### v0.2.2（2026-11-28）

- **未知/幻觉工具名本地快速拦截与错误原文保留：**
  - `pages/content/src/core/metaTools.ts` 与 `pages/content/src/core/mcp-client.ts`：新增 `buildUnknownToolError()` 并在 `McpClient.callTool()` 进入代理调用前做本地预检；命中不在当前已加载列表中的工具名（跳过元工具、`browser_*` 虚拟工具及空目录）时立即抛出自愈提示，列出同前缀可用工具（超 12 个时提示 `tool_lookup`），并在识别到编辑类工具名时结合 `resolveWebCodexFileTools()` 指向可用的 `run_shell` / `edit_project_files`，同时明确禁止模型停下要求用户刷新 `tools/list`。
  - `pages/content/src/render_prescript/src/renderer/components.ts` 与 `functionHistory.ts`：将 `Unknown tool` 纳入 `isStructuredToolError` 正则，保留本地拦截原文，避免被改写为断连或超时提示。
  - `pages/content/src/core/metaTools.test.ts` 与 `scripts/dom-tests/gemini.test.ts`：新增 3 组 `buildUnknownToolError` 单测与 Gemini 卡片 `Unknown tool` 原文保留 DOM 回归断言。
- **WebCodex 首轮引导扩展为 `WEBCODEX RULES`：**
  - `pages/content/src/components/sidebar/Instructions/webcodexInstructions.ts` 与 `instructionGeneratorCompact.ts`：`resolveWebCodexFileTools()` 扩展解析 `search_project_texts` 与 `read_files`（按实际暴露工具按需拼装，不提及未启用工具）；`buildWebCodexFileEditGuidance()` 标题升级为 `WEBCODEX RULES`，补入 `search_project_texts`（`path` 放进 `queries[]` 内、省略多余 `context_before`/`context_after`）与 `read_files`（合并区间、`start_line`+`limit` 而非 `end_line`、避免重复读取）规则；`generateInstructionReminder()` 改为按 `wcFiles?.editProjectFiles` 判空。
  - `pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts`：更新断言并新增局部禁用工具（无 `edit_project_files` / 仅 `search_project_texts` / 仅 `read_files` / 非 WebCodex 服务隔离）单测（总单测 46 -> 50）。
- **跨平台 WebCodex 启动脚本与双语指南精简：**
  - 新增 `scripts/webcodex/start-mcp-webcodex.mjs`，统一封装 Windows / macOS 的 `webcodex-server` / `webcodex-runner` 探测、配置生成、Proxy 启动及无界面开机自启（Windows 计划任务 / macOS `launchd`）；同步精简 [WEBCODEX_WINDOWS.md](WEBCODEX_WINDOWS.md)、[WEBCODEX_MACOS.md](WEBCODEX_MACOS.md) 及对应英文版与 [README.md](README.md) 入口说明。

### v0.2.1（2026-11-28）

- **WebCodex `v0.5.1` 与跨平台 RTK `run_shell` 规则增强：**
  - `pages/content/src/components/sidebar/Instructions/rtkInstructions.ts`：`resolveWebCodexRtkTools` 支持以 `run_shell` 与（无前缀时）`list_projects + edit_project_files` 识别 WebCodex 服务端；`buildRtkInstructions` 改为优先为 `run_shell` 生成 `rtk` 规则，仅在禁用 `run_shell` 时回退到 `run_process`；明确列出 `rtk git`、`rtk rg`、`rtk find "*" <dir>`、`rtk tsc`/`pytest`/`cargo`/`docker`，自定义 `pnpm`/`npm` 脚本改用 `rtk test <cmd>` / `rtk err <cmd>` 避免走 `rtk fallback`；规避 Windows `rtk tree`/`ls`/`grep` 兼容性问题，同时保留 macOS/Linux 的 `rtk ls` 并严禁包裹写文件、`python -c`、重定向或管道；取消 `run_shell` 下强制前置 `work_on_project` 的提示，减少首轮多余调用。
  - `pages/content/src/components/sidebar/Instructions/webcodexInstructions.ts` 与 `instructionGeneratorCompact.ts`：`resolveWebCodexFileTools` 与 `isWebCodexGroup` 兼容无 `work_on_project` 的 `v0.5.1` `cli` 无前缀服务；`generateInstructionReminder` 同步优先使用 `run_shell` 的 `rtk` 提示；`DISCOVERY` 收紧为禁止对已直出核心工具重复调用 `get_tool_schema`（除非调用失败）。
  - `packages/shared/lib/i18n/locales/zh-CN.ts`：更新 `instructions.useRtkDesc`，说明支持 `run_shell` 或 `run_process`。
  - `pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts`：新增 4 组单测（42 -> 46），覆盖 `v0.5.1` `cli` 9 工具面、`v0.5.0` 回退、无前缀识别与非 WebCodex `run_shell` 隔离。
- **安装、Windows `v0.5.1` 与 RTK 文档完善：**
  - 拆分 [BUILD_FROM_SOURCE.md](BUILD_FROM_SOURCE.md) / [BUILD_FROM_SOURCE.en.md](BUILD_FROM_SOURCE.en.md) 与 [RTK_GUIDE.md](RTK_GUIDE.md) / [RTK_GUIDE.en.md](RTK_GUIDE.en.md)，在 [README.zh-CN.md](README.zh-CN.md) / [README.md](README.md) 主推 Release `.zip` 预构建包（说明解压根目录即含 `manifest.json`、无 `dist/` 目录）并补充三自动选项 `> [!TIP]` 提示。
  - 更新 [WEBCODEX_WINDOWS.md](WEBCODEX_WINDOWS.md) / [WEBCODEX_WINDOWS.en.md](WEBCODEX_WINDOWS.en.md)（PowerShell 脚本自动从 `desktop-state.json` 读取 `runtime.server_url`）与 [WEBCODEX_MACOS.md](WEBCODEX_MACOS.md) / [WEBCODEX_MACOS.en.md](WEBCODEX_MACOS.en.md)（补充 GUI 启动时的 `~/.zshenv` `PATH` 导出说明）。

### v0.2.0（2026-11-27）

- **macOS `Cmd+Enter` 键盘路径与轮次归属门控兼容：**
  - `pages/content/src/services/input-chips.ts`：`isChipSubmitEnter` 与 `onKeydown` 新增 `metaKey`（`Cmd+Enter`）支持，同时保持 Windows 下的 `Ctrl+Enter` 与普通 `Enter` 路径不变。
  - `pages/content/src/render_prescript/src/provenance/aistudioTurnGate.ts`：`onKeyDown` 接受单修饰键 `ctrlKey || metaKey`（并排除双修饰键同时按下）。
  - `pages/content/src/render_prescript/src/provenance/aistudioAppsTurnGate.ts`：`onWindowKeydown` 校验单修饰键 `hasPrimaryModifier = (e.ctrlKey && !e.metaKey) || (e.metaKey && !e.ctrlKey)`。
  - `pages/content/src/plugins/adapters/aistudio-apps.ts`：超时回退的合成键盘事件改为按 `isMac` 分发（`ctrlKey: !isMac, metaKey: isMac`）。
  - `scripts/dom-tests/aistudio.test.ts` 与 `scripts/dom-tests/aistudio-apps.test.ts`：补充 `Cmd+Enter` 轮次门控与超时回退派发用例。
- **macOS CI 与自动化构建发布：**
  - 新增 `.github/workflows/release-zip.yml`，在 `macos-latest` 上按 `pnpm build` -> `pnpm type-check` -> `pnpm test:unit` -> `pnpm test:dom` 顺序验证（保证干净检出时先生成 `@extension/i18n/lib/i18n.js`），并在推送 `v*` tag 时自动创建 Release 并上传 `mcp-superassistant-g-${LABEL}-chrome.zip`。
  - `.nvmrc` 设为 `22` 并将根 `package.json` `engines.node` 提升至 `>=22.13.0`（适配 `eslint-visitor-keys@5.0.1`）。
- **WebCodex 双语 OS 独立指南拆分：**
  - 新增 `WEBCODEX_MACOS.md`（内置顶部一键 `~/start-mcp-webcodex.sh` 启动脚本）与 `WEBCODEX_WINDOWS.md`，并在 `README.md` 保留通用说明与文档链接（Windows 保持 `v0.5.0`，macOS 保持 `v0.5.1`）。

### v0.1.9（2026-11-27）

- **修复 `Remind` 合并提示词误判为空白“工具结果”与 `<hr>` 分割失效（`functionResult.ts`、`functionResultObserver.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`generateInstructionReminder()` 正文包含说明文字 `then STOP for <function_result>`，但既不带 `<system>` 也不带闭合标签 `</function_result>`。`renderFunctionResult()` 此前先以松散的 `content.includes('<function_result')` 命中并截取出空串，吞掉用户提问且渲染出无法展开的空白“工具结果”卡片；此外宿主 Markdown 渲染器会把 `\n\n---\n` 转成 `<hr>`，导致 `textContent` 中不存在 `---` 而无法分离用户正文。
  - 修复：在 `functionResult.ts` 与 `functionResultObserver.ts` 中显式识别 `[MCP SuperAssistant reminder]`，复用现有国际化键 `chips.mcpReminder` 渲染为可展开的 **MCP提醒 / MCP Reminder** 卡片；当 `textContent` 无 `---` 时直接按指令/提醒起始标记（`splitIdx = sep >= 0 ? sep : sysIdx`）切分以保留用户提问；同时要求 `<function_result\b[^>]*>([\s\S]*?)<\/function_result>` 成对出现才按工具结果折叠，并在 `scripts/dom-tests/gemini.test.ts` 新增覆盖 `---`、`<hr>` 与未闭合提及场景的回归用例。
- **修复 AI Studio Build / Apps 首页 MCP 按钮位置与工作区气泡折叠（`aistudio-apps.ts`、`aistudio.adapter.ts`、`config.ts`、`scripts/dom-tests/aistudio-apps.test.ts`）。**
  - 修复：在 `aistudio-apps.ts` 新增仅于 `isAistudioAppsRoute()` 生效的 `findAistudioAppsButtonInsertionPoint()`，定位 `ms-applet-generator-form .actions-container` 并插在 `:scope > ms-add-media-menu` 之后、`span.spacer` 之前且垂直居中对齐，避免回退到外层纵向 `.prompt-input-wrapper`；在 `config.ts` 为 `aistudio` 的 `function_result_selector` 追加 `'ms-code-assistant-chat .bubble.user'`；并在 `scripts/dom-tests/aistudio-apps.test.ts` 补充对应回归用例。
- **在 Gemini `Remind` 中补充 `python -c` 引导（`instructionGeneratorCompact.ts`、`instructionGeneratorCompact.test.ts`）。**
  - 改进：`generateInstructionReminder()` 在检测到 Gemini 宿主时将编辑后备引导细化为 `short python -c script`，保持 `< 750` 字符预算并更新单元测试覆盖非 Gemini 与 Gemini 两种输出。

### v0.1.8（2026-11-27）

- **修复多调用 JSONL 代码块中后续卡片卡死在 `.function-loading`（`functionBlock.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`renderFunctionCall()` 的早退跳过条件仅检查第 0 张卡（`.function-block[data-block-id="${blockId}"]`）是否带有 `.function-complete` 以及整体 `functionInfo.isComplete`。在多调用 JSONL 块中，第 1 个调用先闭合时第 0 张卡即获得 `.function-complete`；随后第 2 个调用分段渲染为 `${blockId}-s1` 且初始处于 `.function-loading`，当第 2 个调用最终参数与 `function_call_end` 到达、`functionInfo.isComplete` 变为 `true` 时，早退分支误判整块已完成并 `return false`，导致第 2 张卡永久冻结在加载态、没有运行按钮且无法自动执行，同时拖住 `automationService` 自动提交最长 60 秒并漏传该卡结果。
  - 修复：在 `renderFunctionCall()` 早退前增加同 block 加载卡与分段数量检查（`!hasLoadingCard && renderedCardCount >= expectedCardCount`，基于 `${blockId}` 与 `${blockId}-s*` 以及 `splitJSONFunctionSegments()`），确保仍有子卡片加载中或尚未渲染全部分段时绝不跳过收尾渲染，并在 `scripts/dom-tests/gemini.test.ts` 新增回归用例。
- **保留结构化 MCP 400 / JSON-RPC 错误原文与输入 Schema（`components.ts`、`functionHistory.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`components.ts` 与 `functionHistory.ts` 的异常捕获分支此前仅用宽松的 `.includes('timeout')` / `.includes('connection')` 匹配错误字符串，会把服务端返回中带有 `timeout_secs`（如 `search_project_texts` 的 `Expected input_schema`）或 `connection` 字段说明的 `MCP error 400` / JSON-RPC `-32602` 错误改写成 `Request timed out. Please try again.`，掩盖真实参数要求。
  - 修复：新增 `isStructuredToolError` 判断（匹配 `/MCP error \d{3}|"jsonrpc"|Expected input_schema|invalid arguments/i`），对结构化工具报错直接保留原始错误消息与 Schema，仅对普通超时/断连错误走友好提示映射，并在 `scripts/dom-tests/gemini.test.ts` 补充 DOM 回归测试。
- **Compact 签名透出对象/对象数组内部必填键，并引导 Gemini 使用 `python -c`（`instructionGeneratorCompact.ts`、`website_specific_instruction/gemini.ts`、`instructionGeneratorCompact.test.ts`）。**
  - 改进：在 `formatCompactTypeHint()` 中新增 `formatObjectRequiredHint()`，对 `object` 及 `items.type === 'object'` 的数组读取内部 `required` 键名（剔除 `_wc`，最多展示 3 个并用 `…` 截断），输出诸如 `queries: {pattern}[]`、`items: {path}[]` 与 `{path, content}` 的紧致提示；同时在 `geminiCompactInstructions` 中补充“复杂脚本优先用 `python -c`，减少 `$` 与管道繁杂的 PowerShell 单行命令”引导，并将 `instructionGeneratorCompact.ts` 的其余自然语言进一步收紧，确保 Gemini 下 17 个 WebCodex 工具精简提示仍低于 2,400 字符预算（已在 `instructionGeneratorCompact.test.ts` 覆盖）。

### v0.1.7（2026-11-27）

- **修复 Gemini 多结果芯片导致输入区错位/光标消失，以及芯片栏单行横向滚动（`gemini.adapter.ts`、`input-chips.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 根因：`GeminiAdapter.getChipAnchors()` 此前直接返回 `resolveComposerRoot(input)`，实际匹配到 Gemini 的内部 CSS Grid / 横向 Flex 容器 `.text-input-field`。把 `#mcp-input-chips-host` 直接 `prepend` 到 `.text-input-field` 内部后，芯片栏占用了与 `.ql-editor` 同行的横向轨道，导致前 2 个芯片将光标右推，第 3 个起将 `.ql-editor` 挤压至 0 宽。
  - 修复：在 `gemini.adapter.ts` 中新增 `resolveChipContainer(input)`（保留 `resolveComposerRoot()` 继续用于发送/停止控件判定），跳过 `.text-input-field`、网格容器与横向 Flex 行，在主聊天区域边界内向上解析到最近的纵向容器（`block` / `flow-root` / `flex-direction: column`）挂载 `#mcp-input-chips-host`；同时在 `input-chips.ts` 的 `CHIP_STYLES` 中改为单行横向滚动（`flex-wrap: nowrap; overflow-x: auto; overflow-y: hidden;`，`.chip { flex-shrink: 0; max-width: 210px; }`），并在 `:host` 补充 `grid-column: 1 / -1;` 防护。
  - 回归测试：在 `scripts/dom-tests/gemini.test.ts` 新增无头 Chrome DOM 用例，复现 `.input-area-container` → `.input-area (flex column)` → `.text-input-field (grid: auto 1fr auto)` → `.ql-editor` 结构，断言挂载目标为 `.input-area` 且连续插入 3 个 `tool-result` 后编辑器的 `left`/`width`/`height` 均保持不变。
- **在精简指令（Compact）中补充条件必选参数签名（`instructionGeneratorCompact.ts`、`instructionGeneratorCompact.test.ts`）。**
  - 根因：`formatCompactParamSignature()` 此前只读取顶层 `required` 数组，导致输出 `work_on_project(instruction)`，模型漏传运行期必填的 `project` / `client_id+path` / `session_id` 来源参数并触发 HTTP 400（`-32602`）。
  - 修复：新增 `extractConditionalSelector()`，在精简签名中展示 `oneOf`/`anyOf` 条件必选分支以及 WebCodex 互斥的 `project | client_id+path | session_id` 选择器，并在 `instructionGeneratorCompact.test.ts` 补充单元测试。

### v0.1.6（2026-11-27）

- **共享、零 Suspense 的界面 i18n 引擎（`packages/shared/lib/i18n/*`、`packages/shared/index.mts`、`packages/shared/tests/i18n.test.ts`）。**
  - 新增编译期键值校验的独立 i18n 模块（`types.ts`、`locales/en.ts`、`locales/zh-CN.ts`、`core.ts`、`react.ts`、`dom.ts`），通过 `chrome.storage.local`（`mcp-ui-language`）与受保护的 `chrome.storage.onChanged` 实现跨上下文同步，支持按 BCP-47 优先级解析 `'auto'` 语言、React 19 `useSyncExternalStore` hook（`useI18n()`）以及面向原生 DOM 工具卡片的实时属性同步（`setI18nText`、`setI18nAttr`、`bindI18nDomSync`）。
  - 在 `packages/shared/tests/i18n.test.ts` 新增单元测试（已接入 `package.json` `test:unit`），校验 `en`/`zh-CN` 键名与占位符一致、中英文混排无多余空格、语言解析以及快照引用稳定性。
- **全量界面本地化与中文排版优化（`Settings.tsx`、`Sidebar.tsx`、`ServerStatus.tsx`、`SetupHelp.tsx`、`AvailableTools.tsx`、`InstructionManager.tsx`、`ConsentBanner.tsx`、`mcpPopover.tsx`、`TabPicker.tsx`、`TabPickerPanel.tsx`、`components.ts`、`functionBlock.ts`、`functionResult.ts`、`functionHistory.ts`、`input-chips.ts`、`sidebar.css`、`pages/options/src/*`）。**
  - 完成侧栏、悬浮菜单、标签页选择器、原生工具卡片、输入芯片以及选项页/授权页的全部界面文案接入，同时保持发给大模型的工具指令生成器、聊天注入文本、宿主页按钮匹配规则和 DOM 测试选择器不变。
  - 在 `sidebar.css` 为 `select`/`option`/`label`/`textarea` 补充中文无衬线字体回退栈，在 `InstructionManager.tsx` 优化 RTK 开关卡片标题与说明的堆叠排版，并同步展开菜单的 Insert/Attach 悬停提示。

### v0.1.5（2026-11-27）

- **Google AI Studio Build / Apps 适配与独立轮次门禁（`aistudio-apps.ts`、`aistudioAppsTurnGate.ts`、`aistudio.adapter.ts`、`aistudioTurnGate.ts`、`plugin-types.ts`、`input-chips.ts`、`index.ts`、`functionBlock.ts`、`components.ts`）。**
  - 新增路由隔离的辅助模块 `aistudio-apps.ts`，同时支持 `/app/apps` 初始生成页输入框（`ms-applet-generator-form` `contenteditable="plaintext-only"`）与 `/apps/<id>` 左侧对话栏（`ms-code-assistant-chat` `<textarea class="cdk-textarea-autosize">`），准确排除右侧竞争的 Monaco 代码编辑器（`.monaco-editor textarea.inputarea`），在提交前等待停止按钮消失，并兼容 `Ctrl+Enter` 与禁用按钮等待状态。
  - 新增 `aistudioAppsTurnGate.ts`，将 `/app/apps` 与 `/apps/*` 与 Playground（`aistudioTurnGate.ts`）彻底隔离：在 `Ctrl+Enter`（忽略 IME 组字）、发送点击和扩展自动发送时武装门禁，支持 `/app/apps` → `/apps/<id>` 首次发送跳转与查询参数变化保持武装状态，刷新或切换应用时阻止历史重放，遵守 `window.__mcpToolEnablement`，并通过 `claimAistudioAppsAutoExecution()` 按轮次去重自动执行。
- **无头 Chrome DOM 回归测试集（`scripts/dom-tests/aistudio-apps.test.ts`、`scripts/dom-tests/run.mjs`）。**
  - 新增 10 条集成测试用例，覆盖落地页与双栏工作区 DOM（含竞争 Monaco `<textarea>`）、历史重放拦截、手动 Run `skipAutoDelivery`、生成中等待停止、草稿编辑或跳转取消、多轮连续执行、跨应用重复调用工具以及 `Disable All` / 单工具禁用规则。

### v0.1.4（2026-11-26）

- **保留 `run_shell` 调用中的正则与换行转义（`jsonFunctionParser.ts`、`webcodexInstructions.ts`）。**
  - 根因：当 `parameter` JSONL 行因包含非 JSON 正则转义（如 `\s`、`\d`）导致 `JSON.parse()` 失败并回退到 `extractJSONParameters()` 正则提取时，链式替换先于 `\\\\` 处理了 `\\n`，把字面量 `\r?\n` 破坏为 `\` 加真换行；同时模型在内联正则脚本中也常因 shell/JSON 三重转义失败。
  - 修复：新增单遍解析的 `unescapePartialJsonString()`，保留非 JSON 正则转义（`\s`、`\d` 等）并仅将 `\\n` 严格还原为 `\n`；同时更新 `buildWebCodexFileEditGuidance()`，引导模型在 `run_shell` 中改用单引号 heredoc（`<<'EOF'` / `@'...'@`）和字面量 `replace`/`split`/`join`。
- **防止 Gemini 历史工具调用重放并持久化失败调用记录（`geminiTurnGate.ts`、`functionBlock.ts`、`index.ts`、`gemini.adapter.ts`、`components.ts`）。**
  - 根因：与 AI Studio（`aistudioTurnGate.ts`）不同，Gemini 仅依赖按 URL 分桶的 `localStorage` 历史记录，且 `components.ts` 仅在成功时调用 `storeExecutedFunction()`。重新加载历史 Gemini 会话时，先前失败/超时或被逐出缓存的卡片可能被误自动执行并把结果发回对话；此外，扩展重载后尚未刷新的旧标签页中的孤立脚本仍可能跑本地元工具并向对话返回 `ERROR: Extension context is invalid`，不带停止按钮的 Angular hydration 也容易被误判为流式输出。
  - 修复：新增 `geminiTurnGate.ts`（`initializeGeminiTurnGate`、`notifyGeminiSubmission`、`observeGeminiBlock`、`canGeminiAutoExecute`），要求 `armed || hasVisibleGeminiStopControl()` 才将未闭合块视为实时流式输出，确保既有/延迟水合/历史轮次卡片保持手动 **Run**，而武装发送（含 `/app` → `/app/<id>` 首轮跳转）及实时重生成正常自动执行；在 `functionBlock.ts` 新增 `isExtensionContextAlive()`、在 `components.ts` 增加 `skipAutoDelivery` 与 `isExtensionContextInvalidError()` 防护；并在 `storeExecutedFunction()` 中记录失败的 `mcpClient.callTool()` 调用（跳过前置 `!isReady()` 与 context-invalid 退出）。
- **单测与 DOM 回归覆盖（`jsonFunctionParser.test.ts`、`instructionGeneratorCompact.test.ts`、`scripts/dom-tests/gemini.test.ts`）。**
  - 新增 `unescapePartialJsonString()` 与回退提取单元测试，校验加入 heredoc 提示后精简指令仍控制在 `< 2,400` 字符以内，并在 Gemini DOM 测试集中覆盖历史重放拦截与失败记录持久化。
- **在精简指令（Compact）中直出核心工具必填参数签名（`instructionGeneratorCompact.ts`）。**
  - 新增 `formatCompactParamSignature()`，为核心工具拼接简洁的必填参数签名（如 `()` 或 `(project, command)`，自动剥离内部 `_wc` 键并标注 `object[]`、`int`、`bool` 等非字符串类型），并更新 `DISCOVERY` 引导模型首轮直接调用核心工具，省去不必要的 `get_tool_schema` 往返。

### v0.1.3（2026-11-26）

- **分层精简 MCP 指令、移除 Gemini 冲突示例与长对话 `Remind`（`instructionGeneratorCompact.ts`、`instructionPipeline.ts`、`website_specific_instruction/gemini.ts`、`webcodexInstructions.ts`、`rtkInstructions.ts`）。**
  - 新增 `partitionToolsForCompactIndex()`，内联 5 个高频 WebCodex 核心工具（`list_projects`、`work_on_project`、`search_project_texts`、`read_files`、`run_shell`），将低频工具折叠为按前缀分组的清单供 `tool_lookup` / `get_tool_schema` 按需查询；收紧 `oneLiner()`（58 字符按词边界截断）和协议措辞，使 Gemini 下 17 个 WebCodex 工具的提示控制在 2,400 字符以内。
  - 在 Compact 模式下使用极简 `geminiCompactInstructions`（单行禁用 Python/`tool_code` 提示），避开旧版 5 条列表与 `json` 代码块示例冲突，同时完整保留 Full 模式兼容性。
  - 新增低于 750 字符的 `generateInstructionReminder()` 用于对话中段轻量级规则提醒。
- **按需元工具精简响应与禁用工具过滤（`metaTools.ts`）。**
  - 新增 `compactInputSchema()` 剥离内部传输键（如 `_wc`）、截断冗长参数说明并将 `get_tool_schema` 序列化为单行 JSON。
  - 更新 `runMetaTool()` 以结合 `enabledTools` 过滤结果，不再把已禁用工具暴露给 `tool_lookup` 或 `get_tool_schema`，并在 `tool_lookup` 中支持空串、`*`、`all` 及多词检索。
- **悬浮菜单精简为 5 个按钮并加入 `Remind`（`mcpPopover.tsx`）。**
  - 将较少使用的 `Tabs` 按钮替换为 `Remind`（通过 `generateInstructionReminder()` 插入 `MCP Reminder` 芯片），保留 `Hide Sidebar` / `Show Sidebar` 及其状态同步（`Insert` / `Remind` / `Attach` / `Hide Sidebar` / `Configure`）。
- **单测与 DOM 回归覆盖（`instructionGeneratorCompact.test.ts`、`metaTools.test.ts`、`scripts/dom-tests/gemini.test.ts`、`pnpm test:unit`）。**
  - 新增精简分组、Gemini 字符预算、`Remind` 输出与元工具 schema 过滤压缩单测，以及 Gemini DOM 下 `MCP Reminder` 芯片插入与发送用例。

### v0.1.2（2026-11-26）

- **修复 Gemini 工具结果展开到输入框后，在模型收尾或 Quill 重排空白时偶发卡住不自动发送（`gemini.adapter.ts`）。**
  - 根因 1：`GeminiAdapter.submitForm()` 先将芯片刷新进 `.ql-editor`，随后若检测到 `findVisibleStopControl(root)` 仍可见（例如第 1 个调用已完成但模型仍在流式输出后续段落或调用）便直接 `abortSubmit`，等待完成后不会重新发送。
  - 根因 2：`getComposerChange()` 使用严格的 `readDraft(snapshot.input) !== snapshot.draft` 对比，Quill 在 `insertText` 后自动规范化段落空白容易被误判为 `draft text changed` 并中止发送。
  - 修复：刷新芯片前若可见 Stop 按钮则有界轮询等待其清除（`STOP_CLEAR_TIMEOUT_MS = 15000`，每 `120ms` 校验 `canProceed()`、URL、编辑器连接与规范化草稿）；刷新后循环在截止时间内容忍瞬时 Stop 状态；在 `getComposerChange()` 中对草稿做空白归一化，并在 `SEND_HINT_RE` 中补充 `发送提示` / `提交`。
- **修复截断或异常的流式工具卡片一直转圈（`streamObserver.ts`、`stalledStreamHandler.ts`）。**
  - 根因 1：`createStalledIndicator()` 移除了 `function-loading` 类但未移除 `.spinner` DOM 节点，导致卡片切换为 `function-stalled` 后仍在转圈。
  - 根因 2：`monitorNode()` 的断流检测仅查询 `.function-block[data-block-id="${blockId}"]`，当多工具调用第 0 段已完成而后续分段 `${blockId}-s1` / `-s2` 中断时会漏检。
  - 修复：断流时匹配 `${blockId}` 及 `${blockId}-s*` 所有仍在加载中的卡片并逐一派发 `stream-abruptly-ended`；在 `createStalledIndicator()` 内清理 `.spinner` 节点。
- **无头 Chrome DOM 回归测试集（`scripts/dom-tests/`、`pnpm test:dom`）。**
  - 新增基于真实扩展模块打包运行的浏览器 DOM 集成测试，覆盖 AI Studio、Gemini 与断流场景（`aistudio.test.ts`、`gemini.test.ts`）。

### v0.1.1（2026-11-25）

- **AI Studio `Ctrl+Enter` 与 `Run` 按钮合并发送指令芯片（`input-chips.ts`、`aistudio.adapter.ts`、`aistudioTurnGate.ts`）。**
  - 通过 `window` 捕获阶段在 `isChipSubmitEnter(e, { allowCtrl: isAistudio })` 中拦截 `Ctrl+Enter`，确保芯片负载先于 AI Studio 自身发送处理器完成合并。
  - 遵守 AI Studio 默认的 `button.ctrl-enter-submits` 模式以保留普通 `Enter` 换行，并在 `insertTextToChatInput` 中避免合并芯片时出现四连换行（`\n\n\n\n`）；发送期间保持监听器挂载以吸收重复按键/点击。
- **修复 AI Studio 首轮工具卡片被共享 `/prompts/new_chat` 执行历史误拦截（`storage.ts`、`functionBlock.ts`、`aistudioTurnGate.ts`）。**
  - AI Studio 在首条模型回复完成后数秒才把 URL 从 `/prompts/new_chat` 跳转到具体会话地址；把首轮调用记录写入 `localStorage['mcp_url_based_function_history']` 会导致之后每次开新对话提问相同内容都被判为 `alreadyExec: true`。
  - 新增 `isAistudioNewChatUrl()` 在共享新对话路由跳过读写 URL 历史，并在 AI Studio 上改用轮次作用域的 `aistudioTurnGate` 溯源与 `claimAistudioAutomaticInvocation()`。
- **AI Studio 及时轮次绑定、鲁棒草稿校验与首轮自动发送 URL 迁移兼容（`aistudioTurnGate.ts`、`functionResult.ts`、`automation.service.ts`）。**
  - 新增即时 `MutationObserver`（`bindObserver`）与微任务/轮询刷新钩子，避免模型长思考超过 `BIND_TIMEOUT_MS` 导致漏绑。
  - 放宽 `draftMatchesTurn()` 对 Angular `#comment` 注释节点、空白折叠及 `<hr>` 的匹配容错，同时对历史与无关轮次保持严格拒绝。
  - 新增 `isSameAistudioConversation()` 并接入 `AutomationService`（`isComposerStillInserted`、`queueDeferredSubmit`、`isDeferredScopeValid`），使 `autoInsert` 与 `autoSubmit` 之间发生 `/prompts/new_chat` → `/prompts/<id>` 跳转时仍可正确发送结果一次。
- **AI Studio 发送按钮作用域收敛与 Angular 表单同步（`aistudio.adapter.ts`、`aistudioTurnGate.ts`、`automation.service.ts`）。**
  - 将 `submitChatInput()` 与 `isAistudioSendControlReady()` 收敛至对应输入容器内的 `findAistudioSendButton(chatInput)`，在 `Stop` 或 `aria-disabled="true"` 时平稳延后；通过原生 `HTMLTextAreaElement.prototype.value` setter 与 `InputEvent('input')` / `change` 确保 Angular 正确更新表单可提交状态。

## 许可证

**MCP SuperAssistant G**（完整衍生作品及 `custom` 分支上的全部新增与修改内容）采用 GNU 通用公共许可证 v3.0 或更高版本（`GPL-3.0-or-later`，完整文本见 [LICENSE](LICENSE)）发布，版权归 `andrewngcanton-gif` 所有（Copyright (c) 2026）。

上游基线（`main` 分支，提交 `30bb204`）衍生自 MIT 许可的 MCP SuperAssistant，原始许可证与版权声明完整保留在 [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT) 中。项目新增源码文件均标注 `Copyright (c) 2026 andrewngcanton-gif` 与 `SPDX-License-Identifier: GPL-3.0-or-later`。

## 仓库分支说明

默认分支为 `custom`。为保持仓库专注在 `main` 与 `custom` 两个分支，`custom` 移除了上游的 Dependabot 定时配置；`main` 分支保留了上游原始配置。两分支共享上游 v0.7.3 源码快照（原始上游提交号记录在快照提交信息中）。
