[English](./README.md) | 简体中文

# chatgpt-codex-tools-mcp

这是一个本地 Streamable HTTP MCP 服务，面向 **ChatGPT**、**Gemini** 及其他本地 MCP 客户端，提供受约束的工作区工具箱，并可选扩展 Web、SQLite 与 Windows 桌面工具。

客户端负责推理；本服务提供限定工作区的文件读取与搜索、Git 检查、预览后确认的编辑、无 Shell 的结构化进程执行，以及按需开启的 Web、SQLite 和 Windows 桌面能力。

> 社区项目，不隶属于 OpenAI、Codex 或 Google。
>
> MCP 端点没有应用层认证。请保持绑定 `127.0.0.1` 并置于可信入口之后。使用 Tailscale Funnel 时，只公开 `127.0.0.1:3334` 的 OAuth Gateway，绝不要把 MCP `3333` 端口直接暴露出去。HTTP 默认校验 `Host`，并始终校验请求携带的 `Origin`；此防护不替代身份认证。

[快速开始](#windows-快速开始) · [工具目录](#工具目录) · [配置](#配置) · [桌面工具](#可选-windows-桌面工具) · [安全规则](#安全规则) · [故障排查](#故障排查)

## 主要功能

- **无状态本地 HTTP MCP**：监听 `http://127.0.0.1:3333/mcp`，MCP 重启后旧对话窗口仍可继续调用
- **多客户端接入**：兼容的本地 MCP 客户端可直连本地 Streamable HTTP；同时提供 OpenAI Secure MCP Tunnel（ChatGPT）和 Tailscale Funnel + 本地 OAuth Gateway（ChatGPT / Gemini）一键远程入口
- **严格工作区边界**：通过 `CTM_ALLOWED_ROOTS` 限定目录，内置常见私密文件与敏感路径拒绝规则
- **预览-确认写入**：多文件编辑与结构化 SQLite 修改均需先预览、再确认
- **无 Shell 结构化执行**：采用 `command` + `args[]` 传参，带超时/输出上限及后台进程树托管
- **尽力脱敏与环境隔离**：输出自动脱敏常见密钥，启动子进程前过滤敏感环境变量
- **默认关闭的可选扩展**：SearXNG 搜索与公共 HTTP 抓取、白名单 SQLite 访问，以及 Windows 桌面查看/输入（`ui_inspect` / `ui_act`）

## 环境要求

- 核心服务需要 Node.js 20 或更高版本（推荐 Node.js 24）
- npm
- 支持 Streamable HTTP 的 MCP 客户端：ChatGPT（Developer Mode 自定义 MCP 应用 / 连接器，可用性取决于套餐与工作区策略）、Gemini（自定义关联应用），或本机直连 `http://127.0.0.1:3333/mcp` 的其他本地 MCP 客户端
- OpenAI Secure MCP Tunnel 路径使用 OpenAI `tunnel-client`；Funnel 路径使用 Tailscale
- SQLite 工具需要支持 `node:sqlite` 的运行时（Node.js 22.5+；推荐 Node.js 24+）

Windows 下，`scripts/start-mcp.ps1` 会先采用显式 PowerShell 参数，再读取环境变量覆盖值，然后读取 `config.json`。如果这些都没有指定运行时，才回退到 `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node` 中的 Codex 捆绑运行时，最后尝试 `PATH` 中的 `node`。相关设置为 `runtime.codexRuntimeRoot` / `CTM_CODEX_RUNTIME_ROOT` 与 `runtime.fallbackNodeBin` / `CTM_FALLBACK_NODE_BIN`。

## Windows 快速开始

初始化前先按客户端选好隧道路径：

| 路径 | 支持客户端 | 入口链路 | 认证方式 | 适用场景 |
| --- | --- | --- | --- | --- |
| **OpenAI Secure MCP Tunnel** | ChatGPT | OpenAI 私有隧道 | Tunnel ID + Runtime API Key（本地 MCP 无认证） | 仅接 ChatGPT、不想开放公网入口 |
| **Tailscale Funnel** | ChatGPT、Gemini | 公网 HTTPS 443 → 本地 OAuth Gateway `3334` | OAuth 自动发现 + 本地 Owner Password | 连接 Gemini，或同一套入口同时给 ChatGPT 和 Gemini 用 |

> 其他支持 Streamable HTTP 的本地 MCP 客户端可直接连接本机 `http://127.0.0.1:3333/mcp`，无需隧道。内置的 Tailscale OAuth Gateway 回调白名单仅放行 ChatGPT、Gemini 及本地回环地址。

### 1. 获取项目

下载最新 GitHub Release 附带的 ZIP 并解压，或克隆仓库：

```powershell
git clone https://github.com/Kerberos255/chatgpt-codex-tools-mcp.git
cd chatgpt-codex-tools-mcp
```

### 2. 初始化一次

运行：

```text
init-windows.cmd
```

初始化器会：

- 询问较窄的允许工作区根路径，例如 `D:\Projects`
- 首次配置时询问使用 `review` 还是 `full` 访问模式
- 安装 npm 依赖并构建 `dist/server.js`
- 让你选择 **OpenAI Secure MCP Tunnel**、**Tailscale Funnel** 或 **两者都配置**
- 首次配置时创建被 Git 忽略的本地 `config.json`；已有配置默认保留，除非显式强制覆盖
- 按选择创建 `tunnel\openai` 和/或 `tunnel\tailscale`，集中保存隧道程序、profile 和本地状态
- 优先复用现有隧道程序；缺少时从对应官方分发源下载（OpenAI `tunnel-client` 会用 `SHA256SUMS.txt` 校验）
- 只生成你实际配置的一个或两个一键启动脚本

按你的选择，项目根目录会出现：

```text
start-openai-mcp.cmd
start-tailscale-mcp.cmd
```

以后可以再次运行 `init-windows.cmd` 补配另一种隧道；已有启动脚本会保留，两种入口可以共存。

- **OpenAI 本地文件**放在 `tunnel\openai`。首次配置且本地无匹配 profile 时，`init-windows.cmd` 会询问 OpenAI Tunnel ID。启动时依次读取环境变量 `CONTROL_PLANE_API_KEY`、可选的 `tunnel\openai\control-plane-api-key.txt`，都没有时用隐藏输入询问。运行密钥应仅赋予该 Tunnel 的 **Tunnels Read + Use** 权限，不要用 Tunnel 管理员密钥替代长期运行密钥。
- **Tailscale 本地文件**放在 `%LOCALAPPDATA%\CodexMcpAuth\tailscale`。初始化器会创建 OAuth 审批页使用的 `owner-password.txt`，OAuth 状态也保存在同一目录。

从 v0.8.1 起，默认 Tailscale 配置保存在当前系统用户的私有目录。旧版升级时，先关闭旧 OAuth 网关和会自动重启它的守护程序，再在新安装目录执行下面的命令。原地升级可把旧目录写成 `.`；旧版用了非默认网关端口，请先把 `CTM_TAILSCALE_GATEWAY_PORT` 设为原来的端口。

```powershell
node scripts/init-tailscale-oauth.mjs --migrate-from 'C:\path\to\previous-install'
```

迁移会先验证复制一致，再移除旧文件，不覆盖不同的私有数据。现有授权和令牌有效期不变；迁移不会撤销此前已泄露的凭据。每个系统用户默认对应一个 Tailscale OAuth 配置。此保护适用于工作区工具，不限制以同一系统用户运行的任意进程。

### 3. 启动 MCP 与隧道

OpenAI Secure MCP Tunnel：

```text
start-openai-mcp.cmd
```

Tailscale Funnel：

```text
start-tailscale-mcp.cmd
```

每个启动器都会在需要时先启动 MCP，然后只启动自己的隧道链路。已健康运行的组件会直接复用，避免重复打开窗口。

正常冷启动时，主要可见控制台窗口为：

- **OpenAI 模式**：**Codex MCP Server** + **OpenAI MCP Tunnel**
- **Tailscale 模式**：**Codex MCP Server** + **Tailscale OAuth Gateway** + **Tailscale Funnel**

Tailscale Funnel 以前台方式运行（`HTTPS 443 → OAuth Gateway 3334 → MCP 3333`）。使用期间请保持该窗口开启；关闭窗口或按 `Ctrl+C` 会停止 HTTPS 443 的 Funnel 映射。如果组件意外退出，重新运行一键启动脚本即可。

### 4. 配置客户端

所有模式下，核心 MCP 服务本身都只绑定在 `127.0.0.1:3333`。

#### ChatGPT — OpenAI Secure MCP Tunnel

在 ChatGPT 的 Developer Mode / Apps 中创建自定义 MCP 应用（可用性与界面标签以 [OpenAI 当前的 Developer Mode / MCP 应用说明](https://help.openai.com/zh-hans-cn/articles/12584461-developer-mode-and-full-mcp-connectors-in-chatgpt-beta) 为准）。选择 **Connection: Tunnel**，选择对应 Tunnel 或粘贴初始化时的 Tunnel ID；如界面询问 MCP 身份验证方式，选择 **No Authentication / 无身份验证**。

#### ChatGPT — Tailscale Funnel

创建自定义 MCP 应用并填入：

```text
https://<你的机器名>.<你的tailnet>.ts.net/mcp
```

使用 OAuth 自动发现。打开授权页后，输入本机 `%LOCALAPPDATA%\CodexMcpAuth\tailscale\owner-password.txt` 中的 Owner Password。首次启用 Funnel 可能需要 tailnet 权限并开启 MagicDNS / HTTPS，详见 [Tailscale Funnel 要求](https://tailscale.com/docs/features/tailscale-funnel)。

#### Gemini — Tailscale Funnel

在 Gemini 的[自定义关联应用](https://support.google.com/gemini/answer/17209137)中，填入同一个以 `/mcp` 结尾的 Funnel HTTPS 地址，Client ID 和 Client secret 留空以使用自动注册。授权前请核对 OAuth Gateway 地址和开放的工具列表。Gemini 可调用服务端已启用的全部工具（包含配置允许的写入或执行工具）。Gemini 不能复用 OpenAI Secure MCP Tunnel。

## 手动安装（Windows、macOS、Linux）

```bash
git clone https://github.com/Kerberos255/chatgpt-codex-tools-mcp.git
cd chatgpt-codex-tools-mcp
npm ci
npm run build
```

从公开模板创建本地配置：

```bash
cp config.example.json config.json
```

Windows PowerShell：

```powershell
Copy-Item config.example.json config.json
```

编辑 `config.json` 后启动：

```bash
npm start
```

核心服务设置直接读取 `config.json` 与环境变量。`runtime`、`proxy`、`environment` 下的 Windows 启动器专用设置由 `scripts/start-mcp.ps1` 应用；环境变量和显式 PowerShell 参数优先于 `config.json` 中的对应值。没有配置文件时，会使用保守默认值。

## 连接路径

本地直连路径（同机客户端）：

```text
本地 MCP 客户端 → http://127.0.0.1:3333/mcp → 仅允许的本地工作区
```

OpenAI 路径：

```text
ChatGPT → OpenAI Secure MCP Tunnel → tunnel\openai\tunnel-client.exe
        → http://127.0.0.1:3333/mcp → 仅允许的本地工作区
```

Tailscale 路径：

```text
ChatGPT / Gemini → Tailscale Funnel HTTPS 443 → OAuth Gateway 127.0.0.1:3334
                 → MCP 127.0.0.1:3333 → 仅允许的本地工作区
```

健康检查：

```text
http://127.0.0.1:3333/healthz
```

Streamable HTTP 端点采用无状态模式：每个请求使用独立的 transport，服务端不依赖内存中的 `Mcp-Session-Id` 注册表。MCP 进程重启后，旧对话窗口也能继续恢复调用，不会被失效会话卡住。

## 工具目录

| 分组 | 工具 | 操作 / 用途 |
| --- | --- | --- |
| Meta | `local_status` | 查看版本、访问模式、根路径、限制和可选功能状态。 |
| Workspace | `open_workspace` | 打开 `CTM_ALLOWED_ROOTS` 下的目录并返回 `workspaceId`。 |
| Files | `files` | `list`、`read`、`search`、`find`；递归 `list` + `depth` 可展开项目目录树。 |
| Git | `git` | 仅本地 `status`、`diff`；GitHub 远端操作交给 GitHub/`gh` 工具。 |
| Edit | `edit` | `preview`、`confirm`，受限多文件编辑预览确认。 |
| Exec | `exec` | 结构化 `run` / `start` / `read` / `stop`；`full` 模式支持经风险检查的 PowerShell `-Command` / `-File`，Windows 包管理器走 Node CLI。 |
| SQLite | `sqlite` | 可选白名单数据库的 `schema`、`select`、`preview`、`confirm`。 |
| Web | `web` | 可选 SearXNG `search` 和公共 HTTP `fetch`。 |
| 桌面 | `ui_inspect` | 可选 Windows 截图与 UI Automation 控件树。 |
| 桌面 | `ui_act` | 可选 Windows 前台窗口锁定输入（需 `full` 模式 + 开启两个桌面开关）。 |

所有可选功能关闭时只列出 6 个核心工具（`local_status`、`open_workspace`、`files`、`git`、`edit`、`exec`）。Web、SQLite 和 Windows 桌面工具仅在启用且可用时才对外列出，可用 `local_status` 查看当前实际生效项。

关键行为说明：

- **`files(action="read")`**：支持 `startLine`（`1` 为首行，`-1` 为末行）和 `maxLines` 分页；文件未变化时传回 `nextStartLine` 续读。向文件末尾定位的扫描上限为 32 MiB。
- **`exec(action="read")`**：支持 `waitMs`（最长 `30000` 毫秒）和可选 `untilText`（在保留的 stdout/stderr 中区分大小写字面匹配），减少空轮询。
- **Windows 后台任务托管**：Windows 下随包附带的原生守护进程会接管每个 `exec(action="start")` 的进程树。显式停止、正常退出或强制结束 MCP 时都会回收整个进程树；客户端断线重连不会中断任务。需要跨 MCP 生命周期常驻的任务请用 Windows 服务或任务计划。源码构建会调用系统 .NET Framework C# 编译器生成守护程序。
- **`sqlite(action="schema")`**：分页返回表结构；把 `nextOffset` 传给 `schemaOffset` 续读，或用 `schemaTable` 查看单表/视图。超大 SQL 定义会标记为省略，不输出截断 SQL。

## 推荐工作流

```text
open_workspace
  → files / git
  → edit(action="preview")
  → 审阅 diff
  → edit(action="confirm", actionId=...)
```

进程执行需要传 action、真实可执行文件和 argv 数组：

```json
{
  "action": "run",
  "workspaceId": "...",
  "command": "npm",
  "args": ["run", "build"]
}
```

argv 参数按原样传递，不解析为 Shell 语法；不支持 Shell 管道、重定向、串联和内置命令。Windows 下，`npm`、`npm.cmd`、`pnpm` 和 `yarn` 会直接通过已安装的 Node CLI 入口运行，无需启用 Shell。

## 访问模式

```text
CTM_ACCESS_MODE=review   # 默认
CTM_ACCESS_MODE=full
```

- `review` 只允许少量检查/测试进程。命令只能填写可执行文件名，不带路径。
- `full` 允许更广的结构化可执行程序。
- `cmd`、`sh`、`bash` 仍被禁止；`full` 模式允许 PowerShell / PowerShell 7 的 `-Command` 与工作区 `.ps1`，并检查明确的高风险操作。
- PowerShell 自动使用 `-NoProfile -NonInteractive`；检查旨在防误操作，**不能替代安全沙箱**。
- 应优先使用专用的读取、Git、编辑、Web 和 SQLite 工具。

## 配置

`config.example.json` 是公开模板。`config.json` 由用户生成或复制，仅供本机使用，并被 Git 忽略。

MCP 服务在启动时读取配置，不支持热加载。修改 `mcp.allowedRoots`、`CTM_ALLOWED_ROOTS` 或可选工具开关后，需重启 MCP 服务。只改允许根目录不需要重新配置隧道。重启后旧 `workspaceId` 会失效，重新调用 `open_workspace` 即可；如果新项目已在允许的根目录下，直接调用 `open_workspace`，无需改配置或重启。

```json
{
  "mcp": {
    "host": "127.0.0.1",
    "port": 3333,
    "allowedRoots": ["D:\\Projects"],
    "accessMode": "review",
    "maxReadBytes": 200000,
    "maxOutputBytes": 200000,
    "httpGuardEnabled": true,
    "httpAllowedHosts": [],
    "httpAllowedOrigins": []
  },
  "runtime": {
    "codexRuntimeRoot": "",
    "fallbackNodeBin": "",
    "npmCache": ""
  },
  "proxy": {
    "url": "",
    "noProxy": "127.0.0.1,localhost,::1",
    "nodeUseEnvProxy": false
  },
  "web": {
    "enabled": false,
    "searchProvider": "none",
    "searxngUrl": "",
    "maxBytes": 200000,
    "timeoutMs": 15000
  },
  "ui": {
    "inspectEnabled": false,
    "actEnabled": false
  },
  "sqlite": {
    "enabled": false,
    "allowedDbs": [],
    "maxRows": 100
  },
  "environment": {}
}
```

常用环境变量覆盖：

| 设置 | 环境变量 | 默认值 |
| --- | --- | --- |
| 主机 / 端口 | `HOST`、`PORT` | `127.0.0.1`、`3333` |
| 允许根路径 | `CTM_ALLOWED_ROOTS` | 当前项目目录 |
| 访问模式 | `CTM_ACCESS_MODE` | `review` |
| 拒绝规则覆盖 | `CTM_DENY_GLOBS` | 内置规则 |
| 读取 / 输出上限 | `CTM_MAX_READ_BYTES`、`CTM_MAX_OUTPUT_BYTES` | `200000` |
| HTTP Host 校验 | `CTM_HTTP_GUARD` | `1`（开启） |
| 允许的 HTTP Host / Origin | `CTM_HTTP_ALLOWED_HOSTS`、`CTM_HTTP_ALLOWED_ORIGINS` | 本地回环 / 空 |
| Web 工具 | `CTM_WEB_TOOLS` | 关闭 |
| 搜索后端 | `CTM_SEARCH_PROVIDER`、`CTM_SEARXNG_URL` | `none` |
| Web 限制 | `CTM_WEB_MAX_BYTES`、`CTM_WEB_TIMEOUT_MS` | `200000`、`15000` |
| Windows 桌面工具 | `CTM_UI_INSPECT`、`CTM_UI_ACT` | 关闭 |
| SQLite 工具 | `CTM_SQLITE_TOOLS` | 关闭 |
| SQLite 白名单 | `CTM_SQLITE_ALLOWED_DBS` | 空 |
| SQLite 行数上限 | `CTM_SQLITE_MAX_ROWS` | `100` |
| 配置路径 | `CTM_CONFIG_PATH` | `<项目>/config.json` |

高级运行时和代理选项见 `env.example`。

`mcp.denyGlobs` 与 `CTM_DENY_GLOBS` 会**替换**内置 deny 列表，而不是在默认规则后追加。若要覆盖，请把仍需保留的全部默认规则与新增规则一起写入。

不要把隧道运行密钥写入 `config.json`。OpenAI Tunnel 的 `CONTROL_PLANE_API_KEY` 应放在当前环境，或 Git 已忽略的本地 `tunnel\openai\control-plane-api-key.txt`。

## HTTP 入口防护

默认校验 `Host`。若可信反代使用非回环 Host，通过 `mcp.httpAllowedHosts` 或 `CTM_HTTP_ALLOWED_HOSTS`（逗号分隔）填写精确的上游 Host（含端口）。留空时允许当前服务端口对应的 `127.0.0.1`、`localhost` 和 `[::1]`。不信任转发 Host 请求头；内置 OAuth Gateway 会把 `Host` 改写为配置的上游地址。

`Origin` 校验始终开启。不带 Origin 的原生客户端仍可连接；携带 Origin 的请求必须匹配 `mcp.httpAllowedOrigins` 或 `CTM_HTTP_ALLOWED_ORIGINS`（逗号分隔）中的精确 HTTP(S) 来源。留空时不允许任何携带 Origin 的请求，不要加入不可信网站。

将 `mcp.httpGuardEnabled: false` 或 `CTM_HTTP_GUARD=0` 仅会关闭 Host 校验，Origin 校验仍保持开启。此防护不替代身份认证，不要将核心 MCP 直接暴露到公网。

## 可选 Web 工具

在 `config.json` 中启用：

```json
{
  "web": {
    "enabled": true,
    "searchProvider": "searxng",
    "searxngUrl": "http://127.0.0.1:8888"
  }
}
```

- `web(action="search")` 只查询配置的 SearXNG 实例。
- `web(action="fetch")` 只接受公共 HTTP(S) 地址，并阻止 localhost、私网目标、嵌入凭据和不安全重定向。
- `web(action="fetch", format="text")` 将 HTML 转换成可读正文，去掉脚本、导航和布局标签；默认 `format="raw"` 保持原始内容兼容。
- 浏览器渲染模式（`render="browser"`）在没有经过验证的网络隔离后端时默认拒绝；支持的抓取模式为静态模式（`static`）。
- 不转发 cookie、浏览器登录态、Authorization 头或客户端证书。

## 可选 SQLite 工具

启用 SQLite 并列出精确数据库路径：

```json
{
  "sqlite": {
    "enabled": true,
    "allowedDbs": ["D:\\Data\\app.sqlite"],
    "maxRows": 100
  }
}
```

- `sqlite(action="schema")` 读取 schema 元数据（支持 `schemaOffset` / `nextOffset` 分页及 `schemaTable` 单表过滤）。
- `sqlite(action="select")` 接受一条只读 `SELECT`/`WITH` 或安全 `PRAGMA`。
- 写入先用 `sqlite(action="preview")`，再用返回的 `actionId` 执行 `action="confirm"`。
- 支持 insert、受限 update/delete、expected 字段复核，以及 `job_json.enabled` 形式的 `jsonSet` 点路径。
- 不暴露原始写入 SQL 或子查询。

## 可选 Windows 桌面工具

两项 Windows 桌面工具默认均关闭。仅在受信任的桌面与连接上通过 `config.json`（或 `CTM_UI_INSPECT` / `CTM_UI_ACT`）开启：

```json
{
  "ui": {
    "inspectEnabled": true,
    "actEnabled": false
  }
}
```

仅开启 `ui.inspectEnabled` 不会启用桌面输入；`ui_act` 必须同时满足 **`full` 访问模式** 以及 `ui.inspectEnabled` 和 `ui.actEnabled` 均开启。

### `ui_inspect`（截图与控件树）

- 支持 `desktop`、`monitor`、`window`、`region` 四种抓图模式，以及只列窗口的 `windows` 模式。
- 默认返回最大宽度 `1280` 的 JPEG 且不读取控件树；需要无损原尺寸用 `format: "png", maxWidth: 0`，需要读取控件时显式传 `includeTree: true`（只读控件不取图可加 `includeScreenshot: false`）。
- 使用物理像素坐标：窗口裁剪相对窗口左上角（也支持按 UIA `automationId` / `elementName` 裁剪），屏幕区域坐标可为负。窗口目标优先传 `windowHandle`，也可按 `windowTitle` 匹配。
- `savePath` 配合 `workspaceId` 可在工作区现有目录新建相对路径的 `.png` 文件；不覆盖已有文件，不支持保存为 JPEG。
- 窗口抓图使用 `PrintWindow`，受保护内容可能显示为空白；返回结果会标明抓图方式与 DPI 模式，不绕过抓图保护。

### `ui_act`（受限前台窗口输入）

- 必须通过 `windowHandle`（推荐）或无歧义的 `windowTitle` 锁定目标窗口，单批最多执行 20 步有序操作（`focus`、`click`、`double_click`、`right_click`、`move`、`drag`、`scroll`、`type`、`hotkey`、`wait`）。
- 支持服务端 DPI / `imageWidth` 坐标换算，以及按 UIA 控件定位（`automationId`、`name`、`controlType`）。
- 屏蔽高危系统快捷键（`Alt+F4`、`Alt+Tab`、`Alt+Escape`、`Ctrl+Alt+Delete`、`Ctrl+Shift+Escape`、`Win+R`、`Win+L`、`Win+X`、`Win+D`、`Win+Tab`）。
- 支持执行后附带一次刷新截图/控件树（`afterInspect`）。

## 文件编辑操作

`edit(action="preview")` 支持多文件批次和以下类型：

```text
replace_text   replace_range   insert_before   insert_after
append         create          overwrite       rename         delete
```

预览会返回 action id 和逐文件 diff。`edit(action="confirm")` 在应用前重新检查工作区和拒绝边界。文件批次不是事务性的，因此应保持批次较小并审阅完整预览。

## 安全规则

- 保持 `HOST=127.0.0.1`。
- 允许根路径应尽量窄；不要使用整个系统盘或 `/`。
- 除非确实需要更广的进程执行或 `ui_act`，否则保持 `review`。
- 不要把核心 MCP 端点直接暴露到公网。
- Tailscale Funnel 属于公网入口；Funnel 必须指向 `127.0.0.1:3334` 的 OAuth Gateway，绝不要直接指向 MCP `3333`。
- 不需要时保持 Web、SQLite 和 Windows 桌面工具（`ui_inspect` / `ui_act`）关闭。
- 脱敏只是最后一道安全网，不是主要边界。
- 每次确认文件或 SQLite 写入前都应审阅预览。

完整策略见 [`SECURITY.md`](SECURITY.md)。

## 开发

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run check
```

测试覆盖配置优先级、无状态 MCP transport 行为、glob 匹配、敏感值脱敏、可选 SQLite 加载、版本/仓库一致性和 CI/CD 闸门。

## CI 与 Release

Pull Request 会在 Node.js 20 和 24 上运行 CI、启动 HTTP 服务做 smoke test、在 Windows 上解析全部 PowerShell 脚本，并干跑一次 Release 打包。

推送与 `package.json` 完全一致的标签（如 `v0.8.0`）后，会触发 Release 工作流。它会确认标签提交属于 `main`、重新运行完整检查、构建包含源码和已编译 `dist` 的 ZIP、生成 `SHA256SUMS.txt`，并自动创建 GitHub Release。

## 从 v0.7.x 升级

- `ui_inspect` 取代旧的 `screenshot` 工具（通过 `ui.inspectEnabled` / `CTM_UI_INSPECT` 显式开启）。
- `exec(action="read")` 的旧参数 `untilPattern` 已替换为区分大小写字面匹配的 `untilText`。
- `mcp.maxSessions` / `CTM_MAX_SESSIONS` 仍为旧配置兼容而保留解析，但无状态 HTTP transport 不再使用此上限。
- `mcp.httpGuardEnabled: false` / `CTM_HTTP_GUARD=0` 现在仅关闭 Host 校验，Origin 校验保持常开。

## 故障排查

### 身份验证行为不符合预期

OpenAI Secure MCP Tunnel 应创建或重新创建 MCP 应用并选择 **No Authentication / 无身份验证**。Tailscale Funnel 出现 OAuth 授权页则是正常行为：使用 OAuth 自动发现，并输入 `%LOCALAPPDATA%\CodexMcpAuth\tailscale\owner-password.txt` 中的 Owner Password。旧应用设置可能仍保留此前的身份验证方式。

### 路径超出允许范围

把项目父目录添加到 `mcp.allowedRoots` 或 `CTM_ALLOWED_ROOTS`，然后重启服务。

### 进程命令被阻止

优先使用专用工具。`review` 模式只接受少量进程；`full` 模式允许经风险检查的 PowerShell `-Command`、`-File`，但这不是完整的脚本沙箱。

### SQLite 工具不可用

启用 SQLite、添加精确数据库路径，并使用支持 `node:sqlite` 的 Node。`local_status` 会显示 SQLite 是否启用以及当前数据库白名单。

### 缺少 `dist/server.js`

```bash
npm ci
npm run build
```

### 缺少隧道程序

重新运行 `init-windows.cmd` 并选择对应隧道。初始化器会优先复用已安装的程序；缺少时，OpenAI `tunnel-client` 会从官方 GitHub Release 下载并校验 SHA256，Tailscale 则从官方稳定版地址下载 Windows 安装器。

## 仓库边界

仓库和 Release 包不会包含：

- `node_modules`
- 本地 `config.json`
- 本地 `tunnel/` 目录（程序、profile、OAuth 状态和运行密钥）
- 本机生成的 `start-openai-mcp.cmd` / `start-tailscale-mcp.cmd`
- 日志或工作区数据

## 许可证

MIT，见 [`LICENSE`](LICENSE)。
