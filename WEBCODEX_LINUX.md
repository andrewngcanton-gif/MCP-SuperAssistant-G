# Linux 与 WebCodex 配合使用指南

<p align="center">
  <strong>中文</strong> &bull; <a href="WEBCODEX_LINUX.en.md">English</a>
</p>

<p align="center">
  <a href="README.zh-CN.md">返回 README</a> &bull; <a href="WEBCODEX_WINDOWS.md">Windows 指南</a> &bull; <a href="WEBCODEX_MACOS.md">macOS 指南</a>
</p>

本指南适用于 Linux 环境，使用独立的启动脚本 `scripts/webcodex/start-mcp-webcodex-linux.mjs`（Windows 与 macOS 继续共用 `scripts/webcodex/start-mcp-webcodex.mjs`，两者互不依赖）。通过下文任一方式启动本地 Proxy 后，扩展默认配置（`Default`）已指向 **SSE** `http://localhost:3006/sse`（如修改过代理端口，请点扩展侧栏齿轮 `⚙` → **在设置中管理** 改为实际端口），点击 **重连（Reconnect）** 并在 **Tools** 标签页确认 WebCodex 工具已启用即可使用。

> **关于官方 Linux 支持现状**：[WebCodex v0.5.1](https://github.com/yyjeqhc/webcodex/releases/tag/v0.5.1) 官方提供的是 **Linux x64 运行时归档**（包含 `webcodex`、`webcodex-server` 与 `webcodex-runner`），**暂未发布 Linux Desktop 安装包**。原生 Linux Desktop 目前仅提供源码预览构建方式，因此本指南以官方 CLI 与运行时归档为准。
>
> **关于 `v0.5.1` 工具数量**：配置中带有 `"X-WebCodex-MCP-Surface": "cli"` 时，`v0.5.1` 返回 9 个核心工具（其余专用工具可通过 `read_tool_manifest` 与 `call_runtime_tool` 按需调用）；`get_tool_schema` 与 `tool_lookup` 为扩展前端内置元工具，不会出现在服务端列表中。

---

## 1. 前置条件

1. 已安装 **Node.js 22**（`22.13.0` 及以上，与仓库 `.nvmrc` 一致）及 Chrome。
2. 从 [WebCodex Releases](https://github.com/yyjeqhc/webcodex/releases) 下载官方 **Linux 运行时归档**（已在 Ubuntu 24.04 x86_64 实测 `v0.5.1`），解压得到 `webcodex`、`webcodex-server` 与 `webcodex-runner`，置于同一目录。
3. 准备好以下三个文件（可通过 WebCodex CLI 初始化生成，或在运行脚本时通过环境变量指定）：

   - `webcodex-user-token`：登录后的用户凭证；
   - `webcodex.env`：服务端环境配置（例如 `WEBCODEX_BIND=127.0.0.1:60143`）；
   - `runner.toml`：Runner 配置（包含允许访问的项目目录）。

   脚本默认会在 XDG 目录中查找上述文件（`$XDG_DATA_HOME/dev.webcodex.desktop`、`$XDG_CONFIG_HOME/webcodex`、`$XDG_DATA_HOME/webcodex`）。若文件位于其他路径，可使用第 4 节列出的环境变量显式指定。

---

## 2. 安装无界面自启（推荐）

在 Linux 终端执行以下两条命令，下载脚本并注册 `systemd --user` 服务：

```bash
curl -fsSL https://raw.githubusercontent.com/andrewngcanton-gif/MCP-SuperAssistant-G/custom/scripts/webcodex/start-mcp-webcodex-linux.mjs -o ~/start-mcp-webcodex-linux.mjs
node ~/start-mcp-webcodex-linux.mjs --install-headless
```

- **离线或手动保存脚本**：可打开 [scripts/webcodex/start-mcp-webcodex-linux.mjs](scripts/webcodex/start-mcp-webcodex-linux.mjs) 复制内容保存至 `~/start-mcp-webcodex-linux.mjs`，再执行第二条命令。
- **服务行为**：创建并启用用户服务 `mcp-superassistant-webcodex.service`，登录后自动拉起 **WebCodex Server、Runner 与本地 Proxy**。若后续修改了环境变量或运行时目录，重新执行安装命令即可生效——脚本会在 `daemon-reload` 后依次执行 `enable` 与 `restart`，不会继续沿用旧进程。
- **内置用户工具路径**：生成的服务 `PATH` 已包含 `~/.local/bin`，便于在 `run_shell` 中调用 RTK 等本地工具。
- **仅自启 Proxy**：若你自行管理 WebCodex 进程（或使用源码预览版 Desktop），改用以下命令仅托管本地 Proxy（对应 `mcp-superassistant-proxy.service`）：

  ```bash
  node ~/start-mcp-webcodex-linux.mjs --install-proxy
  ```

- **预览与取消自启**：附加 `--dry-run` 可预览将写入的 systemd 单元内容而不修改系统或配置；取消自启请运行：

  ```bash
  node ~/start-mcp-webcodex-linux.mjs --uninstall
  ```

---

## 3. 前台运行与手动配置

如需临时在前台运行代理，或仅生成配置文件：

```bash
# 前台运行本地 Proxy（按 Ctrl+C 退出）
node ~/start-mcp-webcodex-linux.mjs

# 仅生成或更新代理配置，不启动 Proxy
NO_START=1 node ~/start-mcp-webcodex-linux.mjs
```

<details>
<summary>展开查看手动配置 `mcp-config.json` 与 `npx` 启动命令</summary>

如果你已有自建的 `mcp-config.json`，可手动合并以下条目（按实际端口和本地 token 替换，切勿提交或公开 token）：

```json
{
  "mcpServers": {
    "webcodex": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:60143/mcp",
      "headers": {
        "X-WebCodex-MCP-Surface": "cli",
        "Authorization": "Bearer <你的 WebCodex token>"
      }
    }
  }
}
```

手动启动本地 SSE Proxy：

```bash
npx -y @srbhptl39/mcp-superassistant-proxy@0.1.9 --config ./mcp-config.json --outputTransport sse --port 3006
```

</details>

---

## 4. 环境变量

| 变量 | 说明 |
| --- | --- |
| `WEBCODEX_PORT` | 强制指定 WebCodex 监听端口 |
| `TOKEN_PATH` | 指定 `webcodex-user-token` 文件路径 |
| `PROXY_PORT` | 修改本地 SSE Proxy 监听端口（默认 `3006`） |
| `CONFIG_PATH` | 指定生成的代理配置文件路径（默认 `$XDG_CONFIG_HOME/mcp-superassistant-webcodex.json`） |
| `WEBCODEX_RUNTIME_DIR` | 指定包含 `webcodex-server` 与 `webcodex-runner` 的目录 |
| `WEBCODEX_ENV_FILE` | 指定 `webcodex.env` 路径 |
| `WEBCODEX_RUNNER_CONFIG` | 指定 `runner.toml` 路径 |
| `NO_START=1` | 仅生成或更新代理配置，不启动 Proxy |

---

## 5. 端口发现与日志排查

- **端口发现机制**：脚本会按环境变量、配置文件与运行中进程的顺序探测端口。探测监听进程时优先使用 `lsof`，未安装 `lsof` 时自动回退至 `ss -ltnp`；可识别 `127.0.0.1:PORT`、`[::1]:PORT`、`0.0.0.0:PORT`、`[::]:PORT` 与 `*:PORT` 等监听形式，并优先选择回环地址。
- **配置与日志路径**：
  - 生成的代理配置：`$XDG_CONFIG_HOME/mcp-superassistant-webcodex.json`（默认 `~/.config/mcp-superassistant-webcodex.json`）；
  - 日志目录：`$XDG_STATE_HOME/mcp-superassistant/`（默认 `~/.local/state/mcp-superassistant/`）。
- **查看服务状态与日志**（仅 Proxy 模式将单元名替换为 `mcp-superassistant-proxy.service`）：

  ```bash
  systemctl --user status mcp-superassistant-webcodex.service
  journalctl --user -u mcp-superassistant-webcodex.service -e
  ```

Ubuntu 24.04 实机验收的环境与测试范围见 [测试与验收记录（docs/testing.md）](docs/testing.md#验收记录)。
