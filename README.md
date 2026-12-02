# MCP SuperAssistant G

<p align="center">
  <img src="chrome-extension/public/superassistant-banner.svg" alt="MCP SuperAssistant G 横幅" width="640">
</p>

<p align="center">
  <strong>中文</strong> &bull; <a href="README.en.md">English</a>
</p>

**MCP SuperAssistant G** 是一款社区增强版 Chrome 扩展（基于 [原版 MCP SuperAssistant v0.7.3](https://github.com/srbhptl39/MCP-SuperAssistant/tree/v0.7.3)），**让 Gemini 网页版与 Google AI Studio 也能像 AI Coding Agent 一样直接参与本地项目开发**——通过连接本地 MCP 工具（如 WebCodex），模型可以在网页对话里自动读取/修改本地代码、执行构建与测试命令，并将多轮工具结果自动回传，形成完整的“思考 → 调用工具 → 看结果 → 继续迭代”闭环。

相比原版，本项目重点修复了多工具并发合批、自动发送卡住与历史对话误回放等高频断点，大幅精简了省 token 的工具说明，并针对 WebCodex 与 RTK 输出压缩做了开箱适配。你可以直接下载 [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) 中的预构建扩展包在 Chrome 开发者模式加载使用，也可从源码自行构建。

原版基线为 `30bb204`。 [`main` 保存原版源码快照，`custom` 是本项目的默认分支](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/compare/main...custom)。

本项目支持并认可 LINUX DO 社区，感谢社区为开发者提供分享和交流的空间。 [LINUX DO 社区](https://linux.do/)

## 目录

- [更新记录](#更新记录)
- [相比原版修复了什么](#相比原版修复了什么)
- [新功能与改进](#新功能与改进)
- [在 Chrome 中安装](#在-chrome-中安装)
  - [1. 下载预构建扩展包（推荐）](#1-下载预构建扩展包推荐)
  - [2. 加载已解压的扩展](#2-加载已解压的扩展)
  - [3. 连接 MCP 服务器](#3-连接-mcp-服务器)
    - [与 WebCodex 配合使用](#与-webcodex-配合使用)
  - [4. 试跑并更新](#4-试跑并更新)
- [已知问题](#已知问题)
- [许可证](#许可证)

## 更新记录

### v0.2.5（2026-12-02）

- **Gemini 跨轮重复调用与连续提问不再停在「运行」。** 同一会话里多轮复用相同命令和 `call_id`、连续发送相同提示词（如「继续」）、点击「重新生成」或卡片先于用户气泡出现时，都能自动执行并回传本轮新结果；同时继续拦截历史对话回放与旧卡重挂。
- **AI Studio Playground 工具卡不再偶发卡在「运行」。** 当工具卡先渲染出来、用户消息文字稍后补齐时，扩展会在轮次确认后自动接续执行一次；若用户在等待期间先手动点了「运行」，也不会再重复执行。
- **修复 Gemini 展开结果重复显示与误留中断警告。** 展开 Gemini 历史或刚回传的「工具结果」卡片不再把同一条输出显示两遍；长命令流式输出短暂卡顿后恢复闭合时，橙色 `Stream ended abruptly` 提示会自动消失。

> 更早版本的更新说明见 [完整更新记录（CHANGELOG.md）](CHANGELOG.md)。

## 相比原版修复了什么

- **自动执行不再频繁卡在「运行」或重复执行。** 修复 Gemini 同会话跨轮复用相同命令 / `call_id`、连续发送相同提示词（如「继续」）、点击「重新生成」时停在「运行」，以及 AI Studio 新对话首轮、长思考或工具卡先于用户消息出现时卡住的问题；等待期间手动点「运行」也不会再重跑第二次。
- **多工具并发合批与自动发送更稳，不再抢跑或漏发。** 同一条回复里的多个工具调用不再卡转圈或被提前拆单，会等齐本批全部工具（含超过 60 秒的慢调用）且等模型停止生成后再合并发出一条结果；同时去掉 Auto Submit 的重复延时等待。
- **历史对话防回放、跨会话隔离与草稿保护。** 刷新或打开 Gemini / AI Studio 历史对话时旧工具卡不再自动重跑（仍可手动点击 **运行**）；工具运行或等待发送期间切换会话会立即取消旧结果、绝不串页，在输入框编辑草稿也会立即中止自动发送；新对话首次分配正式链接或仅开关侧栏时正常回传。
- **手动发送合并指令、快捷键与输入框排版修复。** 修复 Gemini 原生发送/回车与 AI Studio `Ctrl+Enter`（及 macOS `Cmd+Enter`）漏带 MCP Instructions 的问题，默认模式下普通 `Enter` 保持换行；插入多个工具结果芯片不再挤占 Gemini 光标；`/usage` 用量页自动暂停侧栏。
- **报错识别、流式提示与卡片显示更可靠。** 保留服务端 400 参数校验原文（不再误报超时/断连）并修复长脚本转义损坏；流式输出中断时及时停转圈，短暂卡顿恢复后自动撤下橙色中断提示；修复 Gemini 展开结果重复显示、`Remind` 误折叠为空白卡片及深色背景下文字看不清的问题。

## 新功能与改进

- 在 Gemini 的 MCP 侧栏打开 **Codex**，可以查看本机任务、切换子代理、跟随最新消息，并向运行中的线程追加指令。[连接方法与演示](docs/codex-panel.md)

- **WebCodex 深度适配、RTK 省流开关与一键启动脚本。** 内置 WebCodex（`v0.5.0` / `v0.5.1`）文件搜索、读取、编辑与多行脚本规则；侧栏可选开启 **Instructions → Use RTK with WebCodex** 压缩长终端输出（实测可省 **77%–97%** token，见 [RTK_GUIDE.md](RTK_GUIDE.md)）；提供 Windows / macOS 跨平台一键启动脚本与独立接入指南。
- **支持 Google AI Studio Build / Apps。** 新增 `/app/apps` 与 `/apps/<id>` 工作区支持，可在左侧对话栏完成多轮自动工具闭环与结果折叠，不影响右侧代码编辑器。
- **简体中文 / 英文双语界面。** 默认跟随浏览器语言自动切换，也可在侧栏设置或扩展选项页随时手动切换并跨标签页实时生效（发给 AI 的工具说明仍保持英文）。
- **悬浮菜单新增「规则提醒（Remind）」。** 长对话里模型忘记工具调用格式时，点一下即可插入轻量提醒芯片随草稿合并发出，不必重发整份工具说明（并移除了少用的 Tabs 按钮）。
- **大幅精简的 Compact 工具说明与本地容错。** 首轮只直出常用核心工具与必填参数，其余按需查询；兼容带前缀的元工具调用，遇到模型编造的不存在工具名时本地即时拦截自纠；「全部禁用」工具后会同步阻止元工具自动执行。
- **开箱即用的跨平台预构建包与 macOS 适配。** GitHub Releases 自动构建发布跨平台 Chrome `.zip` 扩展包（免源码编译），并适配 macOS `Cmd+Enter` 发送。
- **CrewDispatch 按需代理配置与全新图标横幅。** CrewDispatch 默认关闭，有需要时可通过配置生成器按需启用（[配置指南](CUSTOMIZATIONS.md#crewdispatch-opt-in-proxy-configuration)）；更新扩展图标与侧栏横幅并移除站外跳转。

## 在 Chrome 中安装

### 1. 下载预构建扩展包（推荐）

1. 前往 [GitHub Releases](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G/releases) 下载最新版本的 **`mcp-superassistant-g-vX.Y.Z-chrome.zip`**（扩展本体为跨平台前端产物，Windows、macOS 与 Linux Chrome 共用同一份压缩包）。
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

[WebCodex](https://github.com/yyjeqhc/webcodex)（Windows 实测 [v0.5.0](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.0) 并兼容 [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1)，macOS 实测 [v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1)）可以把你电脑上的代码目录打包成“读文件 / 搜代码 / 跑终端命令”等 MCP 工具，让网页里的 Gemini 或 AI Studio 也能像本地编程助手一样查看和修改你的本地项目。

整体连接链路如下（本地 Proxy 负责把本扩展使用的 SSE 协议桥接到 WebCodex 的 `/mcp` 接口）：

```text
网页 AI（Gemini / AI Studio） ←→ 本浏览器扩展 ←→ 本地 Proxy（SSE） ←→ WebCodex（本地项目）
```

**通用前置条件**：先启动本地 WebCodex Desktop（或服务端）与 Runner，完成登录并添加你要让 AI 访问的项目目录，确认 Runner 状态显示 **已连接**。然后按系统选择对应的完整接入页面：

- **[macOS 接入指南（WEBCODEX_MACOS.md）](WEBCODEX_MACOS.md)** — 两行命令接入共享跨平台脚本与 `launchd` 无界面 CLI + Proxy 开机自启，并附轻量 Desktop、手动配置与进阶参数。
- **[Windows 接入指南（WEBCODEX_WINDOWS.md）](WEBCODEX_WINDOWS.md)** — 两行命令接入共享跨平台脚本与无界面 CLI + Proxy 开机自启（省约 480 MB 内存），并附轻量 Desktop、手动配置与进阶参数。
- **[RTK 输出压缩配置指南（RTK_GUIDE.md）](RTK_GUIDE.md)** — 3 步完成 Windows / macOS RTK 安装、开启扩展开关与查看省流统计（兼容 `v0.5.0` / `v0.5.1`，可与本机 Codex CLI 共用统计库）。

Proxy 启动后，在扩展侧栏连接设置中选 **SSE**、**Server URI** 填 `http://localhost:3006/sse` 点击 **Connect**，并在 **Tools** 标签页确认 WebCodex 工具已启用即可开始使用。

### 4. 试跑并更新

- 在聊天输入框旁打开 **MCP** 菜单，点 **Insert** 加入 MCP Instructions，再输入一条只读测试请求一起发送（接 WebCodex 时可直接发「列出我的 WebCodex 项目」验证 `list_projects`）。模型生成工具卡片后，先手动点 **Run** 验证，再按需开启自动执行、插入和发送。

> [!TIP]
> **体验最佳建议**：验证首次工具调用正常后，推荐同时开启 **自动执行**、**自动插入**、**自动发送** 三个自动选项，实现多轮工具调用自动闭环，整体体验最佳。

- 更新时：
  - **使用 Release 预构建包**：下载新版 `.zip` 覆盖解压到同一固定目录，回到 `chrome://extensions/` 点击本扩展的 **重新加载**，再刷新已打开的聊天页。
  - **从源码构建**：见 [更新源码并重新构建](BUILD_FROM_SOURCE.md#更新源码并重新构建)。
  - 遇到 `Extension context is invalid` 时，同样需要刷新聊天页重新注入扩展脚本。

## 已知问题

- **Gemini 长对话中可能忘记工具调用方式。** 如果模型不再按规则调用工具，在输入框旁的 **MCP** 悬浮菜单点 **规则提醒**（英文界面为 **Remind**）插入一条轻量规则提醒即可。因为开场已经发送过的完整工具清单和参数说明仍在当前会话历史上下文中，模型只是在长对话里出现了格式/规则漂移，通常不需要再点 **直接插入 / 作为附件** 重复发送整份 MCP Instructions，这样能节省大量 token；仅在新开对话或增删启用工具后，才需要重新发送完整指令。
- **Gemini 偶尔在显示思考/进度后突然清空并停住。** 在长会话或高推理模式下，工具结果回传后模型偶发出现空回复或前端进度回滚，导致工具链中断。通常**无需刷新页面**，直接在当前对话输入「继续」或 `?` 即可唤醒下一轮（刚才的工具结果已在上下文中）；如果中断恰好发生在写文件或 Git 操作附近，建议先让模型核对当前文件/仓库状态再继续，避免重复执行副作用；仅当网页本身无响应时再刷新页面。
- **工具调用偶尔返回 HTTP 400 或超时。** 个别调用报错后，模型有时能换用合适的工具继续。MCP Instructions 明确提示，WebCodex 的 `edit_project_files` 首次报错时改用同一服务上可用的 `run_shell`。其他工具报错或超时后的处理取决于模型和错误类型。若修改文件的调用超时，重试前先检查文件是否已被修改。
- **测试环境。** 本扩展已在 Windows 11 Chrome（配合 WebCodex v0.5.0）与 macOS Apple Silicon（M1）Chrome（配合 WebCodex v0.5.1，并接入 GitHub Actions macOS 自动化 DOM 测试）上完成实测。

## 许可证

本项目（**MCP SuperAssistant G**）及其在 `custom` 分支上的新增与修改代码采用 [GNU 通用公共许可证 v3.0 或更高版本（GPL-3.0-or-later）](LICENSE) 发布，版权归 `andrewngcanton-gif` 所有。

上游基线代码来自 [MCP SuperAssistant](https://github.com/srbhptl39/MCP-SuperAssistant)（原版提交 `30bb204`），其原始 MIT 许可证与版权声明完整保留在 [LICENSE-UPSTREAM-MIT](LICENSE-UPSTREAM-MIT) 中。感谢原作者和社区贡献者。
