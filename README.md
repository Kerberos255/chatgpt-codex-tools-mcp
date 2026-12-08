[简体中文](./README.zh.md) | English

# chatgpt-codex-tools-mcp

A local Streamable HTTP MCP server for **ChatGPT**, **Gemini**, and other local MCP clients — providing a constrained workspace toolbox with optional Web, SQLite, and Windows desktop tools.

The client handles reasoning; this server provides workspace-scoped file reading and search, Git inspection, preview-before-confirm edits, shell-free structured process execution, and opt-in Web, SQLite, and Windows desktop capabilities.

> Community project; not affiliated with OpenAI, Codex, or Google.
>
> The MCP endpoint has no application-layer authentication. Keep it bound to `127.0.0.1` behind a trusted ingress. With Tailscale Funnel, expose only the OAuth Gateway on `127.0.0.1:3334`, never MCP port `3333` directly. HTTP validates `Host` by default and always checks any supplied `Origin`; these checks do not replace authentication.

[Quick start](#windows-quick-start) · [Tools](#tools) · [Configuration](#configuration) · [Desktop tools](#optional-windows-desktop-tools) · [Security](#security-rules) · [Troubleshooting](#troubleshooting)

## Highlights

- **Stateless local HTTP MCP** at `http://127.0.0.1:3333/mcp` — existing chats keep working across MCP restarts
- **Flexible client access** — direct local Streamable HTTP for compatible local MCP clients, plus one-click OpenAI Secure MCP Tunnel (ChatGPT) and Tailscale Funnel + local OAuth Gateway (ChatGPT & Gemini)
- **Strict workspace boundaries** via `CTM_ALLOWED_ROOTS` plus built-in deny rules for common private files and sensitive paths
- **Preview-then-confirm writes** for multi-file edits and structured SQLite updates
- **Shell-free process execution** with structured `command` + `args[]`, time/output caps, and managed background process trees
- **Best-effort secret redaction** on tool output and environment filtering before process spawn
- **Opt-in extensions (off by default)**: SearXNG search & public HTTP fetch, allowlisted SQLite access, and Windows desktop inspection/input (`ui_inspect` / `ui_act`)

## Requirements

- Node.js 20 or newer for the core server (Node.js 24 recommended)
- npm
- A Streamable HTTP MCP client: ChatGPT (custom MCP apps / connectors in Developer Mode, depending on plan and workspace policy), Gemini (custom Connected Apps), or any local MCP client connecting to `http://127.0.0.1:3333/mcp`
- OpenAI `tunnel-client` for the OpenAI Secure MCP Tunnel path, or Tailscale for the Funnel path
- SQLite tools require a runtime with `node:sqlite` support (Node.js 22.5+; Node.js 24+ recommended)

On Windows, `scripts/start-mcp.ps1` resolves Node from explicit PowerShell parameters first, then environment overrides, then `config.json`. If none of those select a runtime, it falls back to the Codex bundled runtime under `%LOCALAPPDATA%\OpenAI\Codex\runtimes\cua_node`, then `node` on `PATH`. Relevant settings are `runtime.codexRuntimeRoot` / `CTM_CODEX_RUNTIME_ROOT` and `runtime.fallbackNodeBin` / `CTM_FALLBACK_NODE_BIN`.

## Windows quick start

Choose the tunnel path that matches your client before initializing:

| Path | Supported clients | Ingress | Auth model | Best for |
| --- | --- | --- | --- | --- |
| **OpenAI Secure MCP Tunnel** | ChatGPT | Private OpenAI tunnel | Tunnel ID + Runtime API key (No Auth on local MCP) | ChatGPT-only setup without public ingress |
| **Tailscale Funnel** | ChatGPT, Gemini | Public HTTPS 443 -> local OAuth Gateway `3334` | OAuth discovery + local Owner Password | Connecting Gemini, or sharing one endpoint across ChatGPT and Gemini |

> Other Streamable HTTP MCP clients can connect directly to `http://127.0.0.1:3333/mcp` on the same machine without a tunnel. The bundled Tailscale OAuth Gateway allowlists ChatGPT, Gemini, and loopback redirect URIs.

### 1. Get the project

Download the ZIP attached to the latest GitHub Release and extract it, or clone:

```powershell
git clone https://github.com/Kerberos255/chatgpt-codex-tools-mcp.git
cd chatgpt-codex-tools-mcp
```

### 2. Initialize once

Run:

```text
init-windows.cmd
```

The initializer:

- asks for narrow allowed workspace roots, such as `D:\Projects`
- asks whether the MCP should use `review` or `full` access mode on first setup
- installs npm dependencies and builds `dist/server.js`
- lets you choose **OpenAI Secure MCP Tunnel**, **Tailscale Funnel**, or **Both**
- creates a Git-ignored local `config.json` on first setup and preserves an existing one unless explicitly forced
- creates `tunnel\openai` and/or `tunnel\tailscale` for tunnel-specific binaries, profiles, and local state
- reuses an existing tunnel runtime when possible; otherwise downloads the selected runtime from its official distribution source (verifying OpenAI `tunnel-client` against `SHA256SUMS.txt`)
- generates only the selected one-click launcher(s)

Depending on your selection, the project root gains:

```text
start-openai-mcp.cmd
start-tailscale-mcp.cmd
```

You can run `init-windows.cmd` again later to add the other tunnel; the existing launcher is preserved so both can coexist.

- **OpenAI local state** lives under `tunnel\openai`. First-time setup asks for the OpenAI Tunnel ID when no matching local profile exists. At startup, the launcher reads `CONTROL_PLANE_API_KEY` from the environment, then `tunnel\openai\control-plane-api-key.txt` when present, or asks with a hidden prompt. Use a runtime key with **Tunnels Read + Use** permission for that tunnel rather than a tunnel-admin key.
- **Tailscale local state** lives under `%LOCALAPPDATA%\CodexMcpAuth\tailscale`. The initializer generates `owner-password.txt` for the local OAuth approval page and stores OAuth state in the same directory.

Starting in v0.8.1, the default Tailscale profile is private to your OS account. When upgrading from an older installation, stop the old OAuth gateway (and any watchdog that restarts it), then run the following from the new installation **before** starting the new gateway. Use `.` if you updated in place. If you used a non-default gateway port, set `CTM_TAILSCALE_GATEWAY_PORT` to that port first.

```powershell
node scripts/init-tailscale-oauth.mjs --migrate-from 'C:\path\to\previous-install'
```

The migration verifies both copies before removing the old files and refuses to overwrite different private storage. It preserves existing authorizations and token lifetimes; it does not revoke a previously exposed credential. The default directory is for one Tailscale OAuth profile per OS user. This protects workspace tools, not arbitrary processes running as the same user.

### 3. Start MCP and your tunnel

For OpenAI Secure MCP Tunnel:

```text
start-openai-mcp.cmd
```

For Tailscale Funnel:

```text
start-tailscale-mcp.cmd
```

Each launcher starts the MCP server when needed, then starts only its own tunnel path. Healthy components are reused instead of duplicated.

On a normal cold start, expect these visible console windows:

- **OpenAI mode**: **Codex MCP Server** + **OpenAI MCP Tunnel**
- **Tailscale mode**: **Codex MCP Server** + **Tailscale OAuth Gateway** + **Tailscale Funnel**

Tailscale Funnel runs in the foreground (`HTTPS 443 -> OAuth Gateway 3334 -> MCP 3333`). Keep its window open while using the Tailscale connection; closing it or pressing `Ctrl+C` stops the HTTPS 443 mapping. If any component stops, rerun the one-click launcher.

### 4. Configure your client

In all modes, the core MCP server remains bound to `127.0.0.1:3333`.

#### ChatGPT — OpenAI Secure MCP Tunnel

Create a custom MCP app in ChatGPT Developer Mode / Apps (see [OpenAI's Developer Mode / MCP apps documentation](https://help.openai.com/en/articles/12584461)). Choose **Connection: Tunnel**, select your tunnel or paste the Tunnel ID used during initialization, and choose **No Authentication** if asked for MCP authentication.

#### ChatGPT — Tailscale Funnel

Create a custom MCP app using:

```text
https://<your-machine>.<your-tailnet>.ts.net/mcp
```

Use OAuth discovery. When the approval page opens, enter the local Owner Password from `%LOCALAPPDATA%\CodexMcpAuth\tailscale\owner-password.txt`. First-time Funnel use requires tailnet permission plus MagicDNS/HTTPS; see [Tailscale's Funnel requirements](https://tailscale.com/docs/features/tailscale-funnel).

#### Gemini — Tailscale Funnel

In Gemini's [custom Connected Apps](https://support.google.com/gemini/answer/17209137), enter the same Funnel HTTPS URL ending in `/mcp` and leave Client ID and Client secret blank to use dynamic registration. Verify the OAuth Gateway URL and exposed tools before approving. Gemini can call any tool enabled on the server, including write or execution tools if configured. OpenAI Secure MCP Tunnel cannot be reused by Gemini.

## Manual installation (Windows, macOS, Linux)

```bash
git clone https://github.com/Kerberos255/chatgpt-codex-tools-mcp.git
cd chatgpt-codex-tools-mcp
npm ci
npm run build
```

Create your local configuration from the public template:

```bash
cp config.example.json config.json
```

On Windows PowerShell:

```powershell
Copy-Item config.example.json config.json
```

Edit `config.json`, then start:

```bash
npm start
```

Core server settings are read from `config.json` and environment variables. Windows launcher-only settings under `runtime`, `proxy`, and `environment` are applied by `scripts/start-mcp.ps1`. Environment variables and explicit PowerShell parameters take precedence over matching `config.json` values. Without a config file, conservative defaults are used.

## Connection path

Direct local path (same machine):

```text
Local MCP client -> http://127.0.0.1:3333/mcp -> allowed local workspaces
```

OpenAI path:

```text
ChatGPT -> OpenAI Secure MCP Tunnel -> tunnel\openai\tunnel-client.exe
        -> http://127.0.0.1:3333/mcp -> allowed local workspaces
```

Tailscale path:

```text
ChatGPT / Gemini -> Tailscale Funnel HTTPS 443 -> OAuth Gateway 127.0.0.1:3334
                 -> MCP 127.0.0.1:3333 -> allowed local workspaces
```

Health endpoint:

```text
http://127.0.0.1:3333/healthz
```

The Streamable HTTP endpoint is stateless: each request uses a fresh transport without an in-memory `Mcp-Session-Id` registry. Existing client windows resume cleanly after an MCP process restart instead of getting stranded on an expired server-side session.

## Tools

| Group | Tool | Actions / purpose |
| --- | --- | --- |
| Meta | `local_status` | Show version, access mode, roots, limits, and optional feature status. |
| Workspace | `open_workspace` | Open a directory under `CTM_ALLOWED_ROOTS` and return a `workspaceId`. |
| Files | `files` | `list`, `read`, `search`, `find`; recursive `list` with `depth` renders a directory tree. |
| Git | `git` | Local `status` and `diff` only. Use GitHub/`gh` tooling for remote operations. |
| Edit | `edit` | `preview` and `confirm` bounded multi-file edits. |
| Exec | `exec` | Structured `run` / `start` / `read` / `stop`, guarded PowerShell `-Command` / `-File` in `full` mode, and Windows package managers via Node CLI. |
| SQLite | `sqlite` | Optional allowlisted `schema`, `select`, `preview`, `confirm`. |
| Web | `web` | Optional SearXNG `search` and public HTTP `fetch`. |
| Desktop | `ui_inspect` | Opt-in Windows screenshots and optional UI Automation control tree. |
| Desktop | `ui_act` | Opt-in Windows input for a locked foreground window (`full` mode + both UI switches). |

With all optional features disabled, 6 core tools are registered (`local_status`, `open_workspace`, `files`, `git`, `edit`, `exec`). Web, SQLite, and Windows desktop tools are advertised only when enabled and available. Check `local_status` to inspect active tools and limits.

Key behavior details:

- **`files(action="read")`**: supports `startLine` (`1` = first line, `-1` = last line) and `maxLines`. Pass `nextStartLine` to continue reading an unchanged file. Tail scans are bounded to 32 MiB.
- **`exec(action="read")`**: supports `waitMs` (up to `30000`) and optional `untilText` (case-sensitive literal substring in retained stdout/stderr) to avoid busy polling.
- **Managed Windows background tasks**: on Windows, the bundled native job guardian owns each `exec(action="start")` process tree. Explicit stop or MCP exit (including forced termination) cleans up the tree, while client disconnects leave it running. Use Windows Services or Task Scheduler for jobs that must outlive MCP. Source builds compile the guardian with the system .NET Framework C# compiler.
- **`sqlite(action="schema")`**: returns a bounded page; pass `nextOffset` as `schemaOffset` to continue, or pass `schemaTable` to inspect one table or view. Oversized SQL definitions are marked as omitted rather than truncated.

## Recommended workflow

```text
open_workspace
  -> files / git
  -> edit(action="preview")
  -> review the diff
  -> edit(action="confirm", actionId=...)
```

For processes, pass an action, a real executable, and an argv array:

```json
{
  "action": "run",
  "workspaceId": "...",
  "command": "npm",
  "args": ["run", "build"]
}
```

Structured argv arguments are passed literally, never parsed as a shell command. Pipelines, redirection, chaining, and shell builtins are not supported. On Windows, `npm`, `npm.cmd`, `pnpm`, and `yarn` run through their installed Node CLI entrypoints without enabling a shell.

## Access modes

```text
CTM_ACCESS_MODE=review   # default
CTM_ACCESS_MODE=full
```

- `review` permits only a small inspection/test process allowlist. Use bare executable names, not paths.
- `full` permits broader structured executables.
- `cmd`, `sh`, and `bash` remain blocked. In `full` mode, PowerShell / PowerShell 7 supports `-Command` and workspace `.ps1` scripts with targeted high-risk-operation checks.
- PowerShell runs with `-NoProfile -NonInteractive`. Script checks help prevent mistakes but are **not an arbitrary-code security sandbox**.
- Prefer specialized file, Git, edit, Web, and SQLite tools over generic process execution.

## Configuration

`config.example.json` is the public template. `config.json` is local, generated or copied by the user, and ignored by Git.

The MCP server reads configuration at startup and does not hot-reload. Restart the server after changing `mcp.allowedRoots`, `CTM_ALLOWED_ROOTS`, or any optional feature switch. Changes to allowed roots alone do not require tunnel reconfiguration. Existing `workspaceId` values do not survive a restart (call `open_workspace` again). To open another project already under an allowed root, call `open_workspace` directly without restarting.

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

Common environment overrides:

| Setting | Environment variable | Default |
| --- | --- | --- |
| Host / port | `HOST`, `PORT` | `127.0.0.1`, `3333` |
| Allowed roots | `CTM_ALLOWED_ROOTS` | current project directory |
| Access mode | `CTM_ACCESS_MODE` | `review` |
| Deny rules override | `CTM_DENY_GLOBS` | built-in deny list |
| Read / output caps | `CTM_MAX_READ_BYTES`, `CTM_MAX_OUTPUT_BYTES` | `200000` |
| HTTP Host check | `CTM_HTTP_GUARD` | `1` (enabled) |
| Allowed HTTP hosts / origins | `CTM_HTTP_ALLOWED_HOSTS`, `CTM_HTTP_ALLOWED_ORIGINS` | loopback / empty |
| Web tools | `CTM_WEB_TOOLS` | disabled |
| Search provider | `CTM_SEARCH_PROVIDER`, `CTM_SEARXNG_URL` | `none` |
| Web limits | `CTM_WEB_MAX_BYTES`, `CTM_WEB_TIMEOUT_MS` | `200000`, `15000` |
| Windows desktop tools | `CTM_UI_INSPECT`, `CTM_UI_ACT` | disabled |
| SQLite tools | `CTM_SQLITE_TOOLS` | disabled |
| SQLite allowlist | `CTM_SQLITE_ALLOWED_DBS` | empty |
| SQLite row cap | `CTM_SQLITE_MAX_ROWS` | `100` |
| Config path | `CTM_CONFIG_PATH` | `<project>/config.json` |

See `env.example` for advanced runtime and proxy overrides.

`mcp.denyGlobs` and `CTM_DENY_GLOBS` **replace** the built-in deny list rather than appending to it. If you override them, include every default pattern you still want protected plus your additional rules.

Do not put tunnel runtime keys in `config.json`. For OpenAI Tunnel, keep `CONTROL_PLANE_API_KEY` in the current environment or the Git-ignored local `tunnel\openai\control-plane-api-key.txt` file.

## HTTP entry guard

Host validation is enabled by default. Set `mcp.httpAllowedHosts` (or `CTM_HTTP_ALLOWED_HOSTS`, comma-separated) to the exact backend Host authorities if your trusted proxy does not use a loopback Host. An empty list defaults to `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>`. Forwarded Host headers are not trusted. The bundled OAuth Gateway rewrites `Host` to its configured upstream.

Origin validation is always active. Native requests without `Origin` remain permitted. Requests supplying an `Origin` must match an explicit HTTP(S) origin in `mcp.httpAllowedOrigins` (or `CTM_HTTP_ALLOWED_ORIGINS`, comma-separated). An empty list allows no supplied origin; do not add untrusted websites.

Setting `mcp.httpGuardEnabled: false` or `CTM_HTTP_GUARD=0` disables only Host validation; Origin checks remain active. These checks do not authenticate clients or make direct public exposure safe.

## Optional web tools

Enable in `config.json`:

```json
{
  "web": {
    "enabled": true,
    "searchProvider": "searxng",
    "searxngUrl": "http://127.0.0.1:8888"
  }
}
```

- `web(action="search")` queries only the configured SearXNG instance.
- `web(action="fetch")` accepts public HTTP(S) URLs and blocks localhost, private network targets, embedded credentials, and unsafe redirects.
- `web(action="fetch", format="text")` extracts readable text from HTML and omits navigation, scripts, and layout markup. The default `format="raw"` preserves the original response body.
- Browser rendering (`render="browser"`) fails closed without a verified network-isolation backend; static fetch is the supported mode.
- No cookies, browser login state, authorization headers, or client certificates are forwarded.

## Optional SQLite tools

Enable SQLite and list exact database paths:

```json
{
  "sqlite": {
    "enabled": true,
    "allowedDbs": ["D:\\Data\\app.sqlite"],
    "maxRows": 100
  }
}
```

- `sqlite(action="schema")` reads schema metadata (paginated via `schemaOffset` / `nextOffset`, or filtered with `schemaTable`).
- `sqlite(action="select")` accepts one read-only `SELECT`/`WITH` or safe `PRAGMA`.
- Writes use `sqlite(action="preview")`, followed by `action="confirm"` with the returned `actionId`.
- Insert, bounded update/delete, expected-field revalidation, and `jsonSet` dot paths such as `job_json.enabled` are supported.
- Raw write SQL and subqueries are not exposed.

## Optional Windows desktop tools

Both Windows desktop tools are disabled by default. Enable them in `config.json` (or via `CTM_UI_INSPECT` / `CTM_UI_ACT`) only on a trusted desktop and connection:

```json
{
  "ui": {
    "inspectEnabled": true,
    "actEnabled": false
  }
}
```

Enabling `ui.inspectEnabled` alone does not enable desktop input. `ui_act` requires **`full` access mode** plus both `ui.inspectEnabled` and `ui.actEnabled`.

### `ui_inspect` (screenshots & control tree)

- Modes: `desktop`, `monitor`, `window`, and `region` capture images; `windows` lists visible windows without capturing.
- Defaults to JPEG (max width `1280`) without a UIA control tree. Use `format: "png", maxWidth: 0` for lossless native resolution, or pass `includeTree: true` explicitly to inspect controls (`includeScreenshot: false` returns controls only).
- Coordinates are physical pixels. Window crops use window-relative `x`/`y` (or UIA `automationId` / `elementName`); region coordinates are screen-relative and may be negative. Target windows by `windowHandle` (preferred) or `windowTitle`.
- `savePath` with `workspaceId` writes a new workspace-relative `.png` in an existing directory without overwriting existing files (JPEG saving is not allowed).
- Window capture uses `PrintWindow`; protected content may appear blank. The response reports capture method and DPI mode without bypassing content protection.

### `ui_act` (guarded window input)

- Requires `windowHandle` (preferred) or an unambiguous `windowTitle` to lock onto a target window before executing up to 20 ordered actions (`focus`, `click`, `double_click`, `right_click`, `move`, `drag`, `scroll`, `type`, `hotkey`, `wait`).
- Supports server-side DPI / `imageWidth` coordinate scaling and UIA control targeting (`automationId`, `name`, `controlType`).
- Blocks dangerous OS hotkeys (`Alt+F4`, `Alt+Tab`, `Alt+Escape`, `Ctrl+Alt+Delete`, `Ctrl+Shift+Escape`, `Win+R`, `Win+L`, `Win+X`, `Win+D`, `Win+Tab`).
- Optionally captures a refreshed screenshot and/or control tree after the batch (`afterInspect`).

## File edit operations

`edit(action="preview")` accepts multi-file batches with these operation types:

```text
replace_text   replace_range   insert_before   insert_after
append         create          overwrite       rename         delete
```

The preview returns an action id and per-file diffs. `edit(action="confirm")` rechecks workspace and deny boundaries before applying the batch. File batches are not transactional, so keep related edits small and review the entire preview.

## Security rules

- Keep `HOST=127.0.0.1`.
- Use narrow allowed roots; never use an entire system drive or `/`.
- Keep `review` mode unless broader process execution or `ui_act` is required.
- Do not expose the core MCP endpoint directly to the internet.
- Tailscale Funnel is public internet ingress; keep Funnel pointed at the OAuth Gateway on `127.0.0.1:3334`, never directly at MCP port `3333`.
- Keep Web, SQLite, and Windows desktop tools (`ui_inspect` / `ui_act`) disabled unless needed.
- Treat redaction as a final safety net, not the primary boundary.
- Review every edit and SQLite preview before confirming.

See [`SECURITY.md`](SECURITY.md) for the full policy.

## Development

```bash
npm ci
npm run typecheck
npm run build
npm test
npm run check
```

The test suite covers configuration precedence, stateless MCP transport behavior, glob matching, secret redaction, optional SQLite loading, repository/version consistency, and CI/CD gates.

## CI and releases

Pull requests run CI on Node.js 20 and 24, smoke-test the HTTP server, parse all PowerShell scripts on Windows, and perform a release-package dry run.

Pushing a tag that exactly matches `package.json`, such as `v0.8.0`, triggers the Release workflow. It verifies that the tagged commit belongs to `main`, runs the full checks, builds a ZIP containing source plus compiled `dist`, generates `SHA256SUMS.txt`, and creates the GitHub Release.

## Upgrading from v0.7.x

- `ui_inspect` replaces the legacy `screenshot` tool (opt-in via `ui.inspectEnabled` / `CTM_UI_INSPECT`).
- Replace `untilPattern` in `exec(action="read")` with the literal, case-sensitive `untilText` parameter.
- `mcp.maxSessions` / `CTM_MAX_SESSIONS` are still accepted for backward compatibility, but the stateless HTTP transport does not use that cap.
- `mcp.httpGuardEnabled: false` / `CTM_HTTP_GUARD=0` disables only Host validation; Origin checks stay active.

## Troubleshooting

### Authentication behavior is unexpected

For OpenAI Secure MCP Tunnel, create or recreate the MCP app with **No Authentication**. For Tailscale Funnel, an OAuth authorization prompt is expected: use OAuth discovery and enter the Owner Password from `%LOCALAPPDATA%\CodexMcpAuth\tailscale\owner-password.txt`. Old app settings may retain a previous authentication choice.

### Path is outside allowed roots

Add the project parent directory to `mcp.allowedRoots` or `CTM_ALLOWED_ROOTS`, then restart the server.

### Process command is blocked

Use specialized tools first. In `review` mode, only the small process allowlist is accepted. `full` allows guarded PowerShell `-Command` / `-File`; other shells remain blocked. Script checks are best-effort, not a sandbox.

### SQLite tools are unavailable

Enable SQLite, add an exact database path, and use a Node runtime with `node:sqlite` support. `local_status` reports whether SQLite is enabled and which databases are allowlisted.

### `dist/server.js` is missing

```bash
npm ci
npm run build
```

### Tunnel runtime is missing

Rerun `init-windows.cmd` and select the affected tunnel. The initializer reuses an installed runtime when possible. Otherwise it downloads OpenAI `tunnel-client` from the official GitHub Release and verifies its SHA256, or downloads the current stable Tailscale Windows installer from Tailscale.

## Repository boundaries

The repository and Release package do not include:

- `node_modules`
- local `config.json`
- the local `tunnel/` directory (binaries, profiles, OAuth state, and runtime keys)
- generated `start-openai-mcp.cmd` / `start-tailscale-mcp.cmd` launchers
- logs or workspace data

## License

MIT. See [`LICENSE`](LICENSE).
