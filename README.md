# MCP SuperAssistant G

<p align="center">
  <img src="chrome-extension/public/superassistant-banner.svg" alt="MCP SuperAssistant G 横幅" width="640">
</p>

<p align="center">
  <strong>中文</strong> &bull; <a href="README.en.md">English</a>
</p>

<p align="center">
  把 Google AI Studio 与 Gemini 网页版订阅变成一个免 API 账单焦虑的本地 AI 编程助手——自动完成「多轮读码 / 搜码 → 改文件 → 跑构建与测试 → 回传结果」的完整闭环。
</p>

<p align="center">
  <a href="https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases"><strong>下载最新 Chrome 扩展（.zip）</strong></a>
  &nbsp;&bull;&nbsp;
  <a href="#在-chrome-中安装">3 分钟快速上手</a>
  &nbsp;&bull;&nbsp;
  <a href="#更新记录">更新记录</a>
</p>

本项目支持并认可 LINUX DO 社区，感谢社区为开发者提供分享和交流的空间。 [LINUX DO 社区](https://linux.do/)

## 目录

- [为什么选择 MCP SuperAssistant G](#为什么选择-mcp-superassistant-g)
- [场景对比](#场景对比)
- [在 Chrome 中安装](#在-chrome-中安装)
  - [1. 下载预构建扩展包（推荐）](#1-下载预构建扩展包推荐)
  - [2. 加载已解压的扩展](#2-加载已解压的扩展)
  - [3. 连接 MCP 服务器](#3-连接-mcp-服务器)
    - [与 WebCodex 配合使用](#与-webcodex-配合使用)
  - [4. 试跑并更新](#4-试跑并更新)
- [新功能与改进](#新功能与改进)
- [相比原版修复了什么](#相比原版修复了什么)
- [更新记录](#更新记录)
- [已知问题](#已知问题)
- [许可证](#许可证)

## 为什么选择 MCP SuperAssistant G

**MCP SuperAssistant G** 是一款社区增强版 Chrome 扩展（基于 [原版 MCP SuperAssistant v0.7.3](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3)），把已有的大模型订阅直接接到本地项目上。三条核心价值：

1. **零 API 账单焦虑，直连顶级长上下文模型。** 复用 Google AI Studio 免费额度，或直接使用你已订阅的 Gemini 网页版额度，无需另行购买 API。内置 **Compact** 精简工具说明控制上下文，并可选开启 **RTK** 压缩冗长终端输出（对搜索、测试、构建等高噪声命令输出可显著减少上下文占用，见 [RTK_GUIDE.md](RTK_GUIDE.md)）。
2. **为 Gemini 与 AI Studio 打磨的免手多轮闭环。** 支持并发与超过 60 秒的慢工具合批，修复跨轮重复调用与自动发送卡住，拦截历史对话回放，切换会话即隔离旧结果，并在输入框编辑草稿时立即中止自动发送。
3. **零构建 `.zip` 安装，兼容任意 MCP 服务器。** 解压 `.zip` 后在 Chrome 直接加载，无需 Git 或 pnpm 源码构建；内置 Windows / macOS / Linux 启动脚本打通 WebCodex，同时兼容标准 MCP 服务器。

## 场景对比

| 场景 / 体验 | 手动复制粘贴 | **MCP SuperAssistant G** |
| --- | --- | --- |
| **多轮与并发工具调用** | 每步都要手动搬运，慢且易错 | 等齐本批工具（含 >60 秒慢调用）后合并发出一条结果，自动闭环 |
| **刷新或浏览历史对话** | 完全依赖手动重发 | 拦截历史回放与旧卡重挂，切换会话即取消旧结果 |
| **Token 与上下文成本** | 每轮重复发送完整指令 | Compact 精简指令 + 可选 RTK 压缩冗长命令输出 |
| **本地化、AI Studio Build/Apps 与安装体验** | — | 中英双语界面、支持 AI Studio Build/Apps、下载 `.zip` 免构建加载 |

## 在 Chrome 中安装

### 1. 下载预构建扩展包（推荐）

1. 前往 [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) 下载最新版本的 **`mcp-superassistant-g-vX.Y.Z-chrome.zip`**（Windows、macOS 与 Linux Chrome 共用同一份压缩包）。
2. 将压缩包解压到一个**长期保留**的固定文件夹（例如 `mcp-superassistant-g/`，不要解压在随时会被清理的临时目录中）。

> [!NOTE]
> **解压后没有 `dist/` 文件夹是正常的**：Release `.zip` 直接打包了构建产物本身，解压后的文件夹根目录就是 **`manifest.json`**（无需再找 `dist/` 子目录）。使用预构建包也**无需安装 Git 或 pnpm**；仅在需要通过 `npx` 启动本地 Proxy 时才需要 Node.js。

如果你希望跟随最新源码提交或自行修改打包，请见 **[从源码自行构建指南（BUILD_FROM_SOURCE.md）](BUILD_FROM_SOURCE.md)**。

### 2. 加载已解压的扩展

1. 在 Chrome 地址栏打开 `chrome://extensions/`，打开右上角的 **开发者模式**。
2. 如果已安装原版或其他同名构建，先停用它们，避免同一个网页有两套扩展脚本运行。
3. 点击 **加载已解压的扩展程序**，选择直接包含 `manifest.json` 的目录：
   - **使用 Release 预构建包**：直接选择刚才解压出来的文件夹本身；
   - **从源码自行构建**：选择 `MCP-SuperAssistant-G/dist`。
4. 打开 Gemini 或 Google AI Studio 的聊天页面。若标签页之前已经打开，刷新一下，再找输入框附近的 **MCP** 按钮或页面侧栏。

### 3. 连接 MCP 服务器

如果已经有扩展可访问的 MCP 服务地址，直接在侧栏配置相应的连接类型和地址。有本地 `stdio` 工具，或希望把多个服务汇总成一个地址时，可以使用原版 MCP SuperAssistant Proxy。

1. 准备自己的 `mcp-config.json`，在 `mcpServers` 中填入工具提供方给出的服务器配置。
2. 在该配置文件所在目录打开终端，运行下面的命令并保持代理运行。

   ```bash
   npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
   ```

3. 打开扩展侧栏的连接设置，连接类型选 **SSE**，**Server URI** 填 `http://localhost:3006/sse`，然后点击 **Connect**。显示 **Connected** 后，到 **Tools** 确认所需工具可见且已启用。

如果需要代理的服务器配置示例或其它传输方式，可参照 [原版代理连接指南](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3#connecting-to-local-proxy-server)。

#### 与 WebCodex 配合使用

[WebCodex](https://github.com/yyjeqhc/webcodex)（Windows 实测 [v0.5.0](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.0) 并兼容 [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1)，macOS 与 Ubuntu 24.04 x86_64 实测 [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1)）可以把本机代码目录封装为「读文件 / 搜代码 / 执行终端命令」等 MCP 工具，使网页端的 Gemini 或 AI Studio 能够直接查看和修改本地项目。

整体连接链路如下（本地 Proxy 负责把本扩展使用的 SSE 协议桥接到 WebCodex 的 `/mcp` 接口）：

```text
网页 AI（Gemini / AI Studio） ←→ 本浏览器扩展 ←→ 本地 Proxy（SSE） ←→ WebCodex（本地项目）
```

**通用前置条件**：在本地完成 WebCodex（Desktop 或服务端与 Runner）的登录与项目目录配置，并确认 Runner 处于 **已连接** 状态。随后按操作系统查阅对应指南：

- **[macOS 接入指南（WEBCODEX_MACOS.md）](WEBCODEX_MACOS.md)** — 两行命令接入共享跨平台脚本与 `launchd` 无界面 CLI + Proxy 开机自启，并附轻量 Desktop、手动配置与进阶参数。
- **[Windows 接入指南（WEBCODEX_WINDOWS.md）](WEBCODEX_WINDOWS.md)** — 两行命令接入共享跨平台脚本与无界面 CLI + Proxy 开机自启（省约 480 MB 内存），并附轻量 Desktop、手动配置与进阶参数。
- **[Linux 接入指南（WEBCODEX_LINUX.md）](WEBCODEX_LINUX.md)** — 面向 Linux 的独立 `systemd --user` 启动脚本（`start-mcp-webcodex-linux.mjs`）；官方 `v0.5.1` 提供 Linux 运行时归档，暂未发布 Linux Desktop 安装包。
- **[RTK 输出压缩配置指南（RTK_GUIDE.md）](RTK_GUIDE.md)** — 3 步完成 Windows / macOS / Linux RTK 安装、开启扩展开关与查看省流统计（兼容 `v0.5.0` / `v0.5.1`，可与本机 Codex CLI 共用统计库）。

Proxy 启动后，在扩展侧栏连接设置中选 **SSE**、**Server URI** 填 `http://localhost:3006/sse` 点击 **Connect**，并在 **Tools** 标签页确认 WebCodex 工具已启用即可开始使用。

### 4. 试跑并更新

- 在聊天输入框旁打开 **MCP** 菜单，点 **Insert** 加入 MCP Instructions，再输入一条只读测试请求一起发送（接 WebCodex 时可直接发「列出我的 WebCodex 项目」验证 `list_projects`）。模型生成工具卡片后，先手动点 **Run** 验证。

> [!TIP]
> **体验最佳建议**：验证首次工具调用正常后，推荐同时开启 **自动执行**、**自动插入**、**自动发送** 三个自动选项，实现多轮工具调用自动闭环，整体体验最佳。

- 更新时：
  - **使用 Release 预构建包**：下载新版 `.zip` 覆盖解压到同一固定目录，回到 `chrome://extensions/` 点击本扩展的 **重新加载**，再刷新已打开的聊天页。
  - **从源码构建**：见 [更新源码并重新构建](BUILD_FROM_SOURCE.md#更新源码并重新构建)。
  - 遇到 `Extension context is invalid` 时，同样需要刷新聊天页重新注入扩展脚本。

## 新功能与改进

- **WebCodex 深度适配、RTK 省流开关与多平台启动脚本。** 内置 WebCodex（`v0.5.0` / `v0.5.1`）文件搜索、读取、编辑与多行脚本规则；侧栏可选开启 **Instructions → Use RTK with WebCodex**，按需压缩搜索、测试、构建等冗长命令输出以减少上下文占用（见 [RTK_GUIDE.md](RTK_GUIDE.md)）；提供 Windows / macOS 共享启动脚本、Linux 独立 `systemd --user` 脚本与分系统接入指南。
- **支持 Google AI Studio Build / Apps。** 新增 `/app/apps` 与 `/apps/<id>` 工作区支持，可在左侧对话栏完成多轮自动工具闭环与结果折叠，不影响右侧代码编辑器。
- **自定义指令跨站点持久化与导入 / 导出。** 自定义指令改由后台服务统一串行持久化到扩展本地存储（`chrome.storage.local`），首次启动自动迁移各站点旧配置并在 Gemini、AI Studio 等多标签页间实时同步，清理站点数据或原地重载扩展均不丢失；侧边栏 **Instructions** 卡片底部同时提供 JSON 导出与 `.json`/`.txt`/`.md` 导入。
- **Gemini 工具报错与裸 JSON 简写块的完整指令自愈。** 覆盖两条独立触发入口，共用每条失败链最多 1 次自动补发完整 MCP 指令的恢复机制（绝不直接执行裸 JSON）：① 在工具调用边界对未知工具、JSON-RPC `-32602` 及 Streamable HTTP `400` 参数校验失败做可信分类，全自动模式下随错误结果自动附带完整指令，否则在失败卡片下方提供行内手动恢复按钮；② Gemini 直接输出裸 `{"tool", "args"}` 简写代码块时（与是否报过 400 无关），立刻提供行内「按 MCP 格式重试」按钮，且在已有自动工具结果回传且全自动开启时自动补发一次完整指令。
- **简体中文 / 英文双语界面。** 默认跟随浏览器语言自动切换，也可在侧栏设置或扩展选项页随时手动切换并跨标签页实时生效（发给 AI 的工具说明仍保持英文）。
- **悬浮菜单新增「规则提醒（Remind）」。** 长对话里模型忘记工具调用格式时，点一下即可插入轻量提醒芯片随草稿合并发出，不必重发整份工具说明（并移除了少用的 Tabs 按钮）。
- **大幅精简的 Compact 工具说明与本地容错。** 首轮只直出常用核心工具与必填参数，其余按需查询；兼容带前缀的元工具调用，遇到模型编造的不存在工具名时本地即时拦截自纠；「全部禁用」工具后会同步阻止元工具自动执行。
- **开箱即用的跨平台预构建包与多系统验证。** GitHub Releases 自动构建发布覆盖 Windows、macOS 与 Linux Chrome 的 `.zip` 扩展包（免源码编译），接入 macOS 与 Ubuntu 24.04 双端 CI 验证（含打包 `.zip` 加载与本地 SSE MCP 校验），并适配 macOS `Cmd+Enter` 发送。
- **CrewDispatch 按需代理配置与全新图标横幅。** CrewDispatch 默认关闭，有需要时可通过配置生成器按需启用（[配置指南](CUSTOMIZATIONS.md#crewdispatch-opt-in-proxy-configuration)）；更新扩展图标与侧栏横幅并移除站外跳转。

## 相比原版修复了什么

<details>
<summary>展开查看完整修复清单（5 项）</summary>

- **自动执行不再频繁卡在「运行」或重复执行。** 修复 Gemini 同会话跨轮复用相同命令 / `call_id`、连续发送相同提示词（如「继续」）、点击「重新生成」时停在「运行」，以及 AI Studio 新对话首轮、长思考或工具卡先于用户消息出现时卡住的问题；等待期间手动点「运行」也不会再重跑第二次。
- **多工具并发合批与自动发送更稳，不再抢跑或漏发。** 同一条回复里的多个工具调用不再卡转圈或被提前拆单，会等齐本批全部工具（含超过 60 秒的慢调用）且等模型停止生成后再合并发出一条结果；同时去掉 Auto Submit 的重复延时等待。
- **历史对话防回放、跨会话隔离与草稿保护。** 刷新或打开 Gemini / AI Studio 历史对话时旧工具卡不再自动重跑（仍可手动点击 **运行**）；工具运行或等待发送期间切换会话会立即取消旧结果、绝不串页，在输入框编辑草稿也会立即中止自动发送；新对话首次分配正式链接或仅开关侧栏时正常回传。
- **手动发送合并指令、多语言控件识别、快捷键与输入框排版修复。** 修复 Gemini 原生发送/回车与 AI Studio `Ctrl+Enter`（及 macOS `Cmd+Enter`）漏带 MCP Instructions 的问题，默认模式下普通 `Enter` 保持换行；Gemini 的发送/停止按钮改为优先按图标语义与输入框作用域识别，兼容日语/法语等非中英文界面并避免误匹配弹窗或侧栏图标；多段草稿保留换行且芯片追加到末尾段落之后，不再插进段落中间或挤占光标；`/usage` 用量页自动暂停侧栏。
- **分层超时防重发、报错识别、流式提示与卡片显示更可靠。** 工具调用支持分层超时（单次最长 120 秒、健康探活 8 秒、IPC 桥 133 秒、队列兜底 138 秒），不再因 30 秒 IPC 超时盲目重发慢命令或把单次超时/400 误判成断连，超时错误会携带等待时长并提示模型重试前先查状态；保留服务端 400 参数校验原文并修复长脚本转义损坏；流式输出中断时及时停转圈，短暂卡顿恢复后自动撤下橙色中断提示；修复工具输出或普通提示词含字面 `<system>` 误折叠为 MCP 上下文，以及 Gemini 指令/提醒/结果气泡展开重复显示、丢失换行、残留 `---`、`Remind` 误折叠为空白卡片和深色背景下文字看不清的问题。

</details>

## 更新记录

### v0.3.0（2026-12-10）

- **新增 Ubuntu / Linux Chrome 支持与双端发布验证。** 预构建 `.zip` 现已覆盖 Windows、macOS 与 Linux Chrome；新增本地 Linux 扩展验收工具（`pnpm test:linux-extension`），可在真实 Linux Chrome 中加载发布 `.zip` 并通过本地 SSE MCP 服务验证连接与工具调用。GitHub Actions 同步新增 `ubuntu-24.04` 验证任务（执行构建、类型检查、单元测试、无头 Chrome DOM 回归与发布 `.zip` 端到端校验），发布 Release 需同时通过 macOS 与 Ubuntu 验证。
- **新增 Linux 独立 WebCodex 启动脚本与中英文接入指南。** 新增 Linux 专用脚本 `scripts/webcodex/start-mcp-webcodex-linux.mjs`（与 Windows / macOS 共用的 `start-mcp-webcodex.mjs` 保持隔离），支持 XDG 配置发现、`lsof` / `ss -ltnp` 端口探测以及 `systemd --user` 无界面开机自启（重装自动执行 `daemon-reload`、`enable` 与 `restart`，服务 `PATH` 默认包含 `~/.local/bin` 便于调用 RTK）；同步新增 [WEBCODEX_LINUX.md](WEBCODEX_LINUX.md) 与 [WEBCODEX_LINUX.en.md](WEBCODEX_LINUX.en.md)，并明确说明 WebCodex `v0.5.1` 目前仅提供官方 Linux 运行时归档、暂未发布 Linux Desktop 安装包。
- **改进 Linux 无头 Chrome DOM 测试兼容性。** `scripts/dom-tests/run.mjs` 在 Linux CI 或设置 `CHROME_NO_SANDBOX=1` 时自动附加所需启动参数，并在浏览器提前异常退出时输出 stderr 诊断信息。

### v0.2.9（2026-12-08）

- **工具调用分层超时（120 秒）与定向 MV3 重试，消除慢命令重复执行和误判断连。** 将单次 MCP 工具调用超时统一提升至 120 秒（配 8 秒探活、133 秒 IPC 桥接与 138 秒自动执行队列兜底），内容脚本仅在 MV3 Service Worker 尚未唤醒（`ipc_undelivered`）时最多重试一次，不再在 30 秒时提前中断并向服务端重发第二条慢命令；单次超时（`-32001`）与 HTTP 400 不再把扩展误判为断连，超时报错会附带工具名、等待时长并提示模型重试前先检查任务状态或输出。
- **防止 `<system>` 与引用标签误触发折叠，并修复 Gemini 指令/提醒气泡重复显示与换行丢失。** 工具输出或普通用户提问中包含字面 `<system>` 或源码里的 `</function_result>` 时，不再误折叠成 MCP 上下文卡片或截断输出；同时修复 Gemini 纯 MCP 指令/提醒气泡在用户消息中重复显示读屏前缀（`你说 ...` / `You said ...`）、合并段落换行以及残留 `---` 分隔线的问题。
- **Gemini 多语言发送/停止控件识别与多段草稿保护。** 新增共享控件与编辑区识别逻辑，优先通过 Material 图标语义与输入框局部作用域识别 Send / Stop 按钮（兼容日/法/德/韩等非中英文界面，并严格排除侧栏或弹窗内的无关图标）；保留 Gemini 多段草稿中的换行，向已有草稿插入芯片时统一追加在末尾段落之后，不再插在段落中间。

> 更早版本的更新说明见 [完整更新记录（CHANGELOG.md）](CHANGELOG.md)，深度定制说明见 [CUSTOMIZATIONS.md](CUSTOMIZATIONS.md)。

## 已知问题

- **Gemini 长对话中可能忘记调用规则。** 若 Gemini 直接输出裸 `{"tool", "args"}` 简写块（无论是否报过 400），卡片下方会立即出现「按 MCP 格式重试」按钮（在已有自动工具结果回传且全自动开启时自动补发一次完整 MCP 指令）；若触发未知工具或 HTTP 400（`-32602`）参数报错，同样支持自动补发一次或点击行内手动恢复按钮。若模型彻底不再尝试调用工具，可先在 **MCP** 悬浮菜单点 **规则提醒**（**Remind**）轻量纠偏，或在很长的对话里直接点 **直接插入** 重发完整规则（多约 1k+ token，但常比多轮反查参数更省）。新开对话或增删工具后也请重发完整指令。
- **工具调用偶尔返回 HTTP 400 或超时。** 在 Gemini 上，结构化的 HTTP 400（`-32602`）参数校验报错会触发完整指令自愈（全自动时自动附带一次，否则提供行内手动恢复按钮）；MCP Instructions 也明确提示 WebCodex 的 `edit_project_files` 首次报错时改用同一服务上可用的 `run_shell`。单次同步工具调用最长等待 **120 秒**（不再在 30 秒时重发，且超时不会误判掉线）；若非异步 Job 工具真的超过 120 秒，服务端命令可能仍在后台执行，报错信息会明确提醒模型重试前先检查状态或输出。
- **平台与浏览器支持范围。** 目前已实测支持 Windows 11 Chrome（配合 WebCodex v0.5.0 / v0.5.1）、macOS Apple Silicon Chrome（配合 WebCodex v0.5.1）与 Ubuntu 24.04 x86_64 Chrome（配合 WebCodex v0.5.1 官方 Linux 运行时归档，无官方 Linux Desktop 安装包；已接入 macOS 与 Ubuntu 自动化 CI 验证）；**暂不支持 Firefox**。

## 许可证

本项目（**MCP SuperAssistant G**）及其在 `custom` 分支上的新增与修改代码采用 [GNU 通用公共许可证 v3.0 或更高版本（GPL-3.0-or-later）](LICENSE) 发布，版权归 `andrewngcanton-gif` 所有。

上游基线代码来自 [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)（原版提交 `30bb204`），其原始 MIT 许可证与版权声明完整保留在 [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT) 中。感谢原作者和社区贡献者。

[`main` 保存原版源码快照，`custom` 是本项目的默认分支](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/compare/main...custom)。

欢迎通过 [GitHub Issues](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/issues) 反馈 Bug 或提出建议；本项目暂不合并外部代码 PR，详情见 [CONTRIBUTING.md](CONTRIBUTING.md)。
