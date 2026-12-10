---
name: opencode-worker-setup
description: Detect the user's local Node.js and OpenCode CLI environment, configure mcp_config.json for the opencode-worker plugin, and verify the bridge end-to-end with selftest.mjs. Use when installing, assembling, or troubleshooting the opencode-worker plugin on a new machine.
---

# OpenCode Worker Setup & Self-Assembly

Follow these steps to adapt the `opencode-worker` plugin to the user's local environment.

## 1. Detect local binaries & runtime topology

First determine where `opencode` runs relative to Antigravity:

- **Local (`AGY_RUNTIME=local`, default)**: `opencode` is installed on the same host.
  - Windows (PowerShell):
    ```powershell
    (Get-Command node -ErrorAction SilentlyContinue).Source
    (Get-Command opencode -ErrorAction SilentlyContinue).Source
    Get-ChildItem "$env:APPDATA\ai.opencode.desktop\cli" -Recurse -Filter "opencode-cli.exe" -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName
    Test-Path "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\resources\opencode-cli.exe"
    ```
  - macOS / Linux:
    ```bash
    which node && (which opencode || which opencode-cli)
    ```
- **Linux / macOS / Windows AGY + Docker OpenCode (`AGY_RUNTIME=docker`)**:
  - Check running containers: `docker ps --format "{{.Names}} {{.Image}}"`
  - Set `AGY_RUNTIME=docker`, `AGY_DOCKER_CONTAINER=<container_name>`, and `AGY_PATH_MAP=<host_root>=<container_root>` (e.g. `/mnt/data/projects=/workspace`).
- **Windows AGY + WSL OpenCode (`AGY_RUNTIME=wsl`)**:
  - Check distros: `wsl.exe -l -q` and `wsl.exe -- which opencode`
  - Set `AGY_RUNTIME=wsl` and optionally `AGY_WSL_DISTRO=<distro>`. Windows paths like `D:\Repo` are automatically converted to `/mnt/d/Repo` unless `AGY_PATH_MAP` overrides them.
- **Container AGY + Container OpenCode**:
  - Option A (with Docker socket mounted): use `AGY_RUNTIME=docker` + `AGY_DOCKER_CONTAINER=<opencode_container>`.
  - Option B (no Docker socket, shared Docker network): run OpenCode in server mode in the worker container and set `AGY_OPENCODE_ATTACH=http://<opencode_host>:4096` (with `opencode` CLI available in the AGY container).

## 2. Check available OpenCode models & proxy preference

Ask the user (or check their OpenCode config) for:
- **Default model** (`AGY_BRIDGE_MODEL`): e.g. `provider/model` (leave empty `""` to use OpenCode's own configured default).
- **Default agent** (`AGY_BRIDGE_AGENT`): e.g. `build` or leave empty `""` for OpenCode's default.
- **Default working directory** (`AGY_BRIDGE_CWD`): usually the user's main workspace root.
- **Worker proxy policy** (`AGY_WORKER_PROXY`):
  - `auto` (default): probes `AGY_WORKER_PROXY_URL` (if set) and falls back to `direct`.
  - `direct`: strips proxy env vars so workers connect directly.
  - `inherit`: inherits the orchestrator's proxy environment.
  - `http://host:port` or `socks5://host:port`: explicit proxy URL.

## 3. Assemble `mcp_config.json`

Update `<plugin-dir>/mcp_config.json` with the detected absolute paths and chosen env vars:
- Set `"command"` to the absolute `node` path (or `"node"` if it is on `PATH`).
- Set `"args"` to `["<plugin-dir>/server/agy-opencode-bridge.mjs"]`.
- If the CLI is in a non-standard location, add `"OPENCODE_CLI": "<path-to-opencode>"` to `"env"`. (Windows OpenCode Desktop installs at `%LOCALAPPDATA%\Programs\ai.opencode.desktop\resources\opencode-cli.exe` are auto-detected starting in v0.8.6.)
- Remove any empty env vars that are not needed.
- Check `~/.gemini/config/mcp_config.json` for any legacy manual `opencode-worker` entry and remove it so Antigravity does not expose duplicate MCP servers.

## 4. Verify with `selftest.mjs`

Run the smoke test from `<plugin-dir>/server` (passing `AGY_BRIDGE_MODEL` if configured):

```bash
node server/selftest.mjs
```

Confirm all checks (`tools/list`, `bridge_info`, `delegate_task sync`, `delegate_task background`, `cli wait`, `task_status`) pass with exit code `0`.

## 5. Enable / Reload

Tell the user to enable (or reload) the `opencode-worker` plugin in Antigravity's Customizations / MCP panel so the updated `mcp_config.json` takes effect.
