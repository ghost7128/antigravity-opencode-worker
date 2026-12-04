# OpenCode Warband (`opencode-worker`)

> **English** | [中文](#中文说明)

A zero-dependency [Antigravity](https://antigravity.dev) plugin that lets Antigravity act as an **architect / orchestrator** and delegate coding tasks, refactors, and test runs to your own **OpenCode CLI** workers (local, Docker, WSL, or remote `--attach`) — complete with a live **OpenCode Warband** side-pane dashboard and `/warband` slash command.

## Features

- **Zero runtime dependencies**: Pure Node.js (`>= 18`) MCP stdio server (`server/agy-opencode-bridge.mjs`, `v0.5.0`) + self-contained single-file MCP App (`server/panel.html`).
- **Live side-pane dashboard (`OpenCode Warband`)**: Monitor running/completed workers, `recent_actions`, `git_summary`, and output tails in real time; click modified files to open them in a side pane, cancel runaway jobs, or send results back to chat.
- **Sync & zero-polling background modes**: Run short tasks synchronously or long tasks in `mode=background` with reactive wakeup via `wait_cmd` (supports batch waiting on multiple `job_id`s at once).
- **Automatic `git_summary` & worktree isolation**: Captures `branch`, `clean`, `git status --short`, and `git diff --stat` on completion; supports `worktree: true` for parallel workers and `session_id` for context continuity.
- **Multi-topology runtime (`AGY_RUNTIME`)**: Supports `local`, `docker` (`docker exec` + `AGY_PATH_MAP`), `wsl` (Windows AGY + WSL OpenCode), and `AGY_OPENCODE_ATTACH` (container-to-container over a shared network).
- **Self-assembling setup skill**: Includes `skills/opencode-worker-setup/SKILL.md` so any Antigravity agent can detect your local/container OpenCode setup, fill in `mcp_config.json`, and run `selftest.mjs`.

## How It Differs from Antigravity `/swarm`

Both provide a side-pane multi-worker UI, but they serve different workflows:

| Dimension | Antigravity `/swarm` | `opencode-worker` (`/warband`) |
| :--- | :--- | :--- |
| **Worker engine & quota** | Native Antigravity subagents using Antigravity's built-in models/quota | External **OpenCode CLI** workers using **your own providers/models** (BYO API, local models, etc.) |
| **Collaboration model** | **Mesh**: peers `@mention` and discuss autonomously on a shared board | **Hub-and-spoke**: Antigravity plans & verifies; OpenCode workers execute self-contained briefs |
| **Execution topology** | Antigravity's own workspace | **Local**, **Docker container**, **WSL**, or **container-to-container (`--attach`)** |
| **Cost & context profile** | Full Antigravity agent loop per worker | Zero-polling `.done.json` wait + auto `git_summary` to minimize orchestrator tokens |
| **Best for** | Open-ended multi-role collaboration (researcher + coder + reviewer) | Keeping Antigravity as architect while offloading heavy coding/tests to fast or local OpenCode models |

## Quick Start

1. **Install the plugin** into your Antigravity plugins directory:
   ```bash
   git clone https://github.com/ghost7128/antigravity-opencode-worker.git ~/.gemini/config/plugins/opencode-worker
   ```
   *(Windows: `C:\Users\<You>\.gemini\config\plugins\opencode-worker`)*
2. **Let Antigravity assemble it for your environment**:
   Open Antigravity and ask:
   > "Help me set up and verify the `opencode-worker` plugin for my OpenCode setup."

   Antigravity will follow `skills/opencode-worker-setup/SKILL.md` to detect your `node` + `opencode` (or Docker/WSL) environment, configure `mcp_config.json`, and run `node server/selftest.mjs`.
3. **Enable & use**:
   - Enable **OpenCode Worker** in Antigravity Customizations.
   - Open the **OpenCode Warband** panel from the side pane `+` menu (or left sidebar) anytime — no slash command required.
   - Optionally type `/warband <task>` to auto-open the panel and dispatch parallel `worktree` workers.

## Directory Structure

```text
opencode-warband/
├── plugin.json                         # Antigravity plugin manifest
├── mcp_config.json                     # MCP server config template (uses ${PLUGIN_ROOT})
├── assets/
│   └── logo.svg                        # Ork Mekboy icon
├── rules/
│   └── AGENTS.md                       # Orchestrator delegation & verification rules
├── skills/
│   ├── opencode-worker-setup/
│   │   └── SKILL.md                    # Guided self-assembly skill
│   └── warband/
│       └── SKILL.md                    # /warband slash command
└── server/
    ├── agy-opencode-bridge.mjs         # Zero-dependency MCP bridge (v0.5.0)
    ├── panel.html                      # Self-contained OpenCode Warband side-pane UI
    └── selftest.mjs                    # End-to-end smoke test
```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `OPENCODE_CLI` | auto-detected | Explicit path to `opencode` / `opencode-cli` binary |
| `AGY_BRIDGE_CWD` | `process.cwd()` | Default working directory for delegated tasks |
| `AGY_BRIDGE_MODEL` | OpenCode default | Default model (`provider/model` or `provider/model#variant`) |
| `AGY_BRIDGE_AGENT` | OpenCode default | Default OpenCode agent name (e.g. `build`, `plan`) |
| `AGY_BRIDGE_MAX_CHARS` | `16000` | Max output characters returned per call |
| `AGY_BRIDGE_TIMEOUT_MS` | `900000` | Default sync timeout in milliseconds |
| `AGY_BRIDGE_LOG_DIR` | `<tmpdir>/agy-opencode-bridge` | Directory for `.jsonl` logs and `.done.json` markers |
| `AGY_RUNTIME` | `local` | `local` \| `docker` \| `wsl` (auto-inferred from `AGY_DOCKER_CONTAINER` / `AGY_WSL_DISTRO`) |
| `AGY_DOCKER_CONTAINER` | *(unset)* | Container name/ID for `docker exec` |
| `AGY_DOCKER_BIN` | `docker` | Custom Docker CLI binary path |
| `AGY_WSL_DISTRO` | *(default distro)* | WSL distro name for Windows AGY + WSL OpenCode |
| `AGY_PATH_MAP` | *(unset)* | Host-to-remote path mapping (`hostPath=remotePath`, e.g. `/mnt/data/projects=/workspace`) |
| `AGY_OPENCODE_ATTACH` | *(unset)* | OpenCode server URL passed to `--attach` (ideal for container-to-container setups) |
| `AGY_WORKER_PROXY` | `auto` | Worker egress policy: `auto` \| `direct` \| `inherit` \| `<proxy-url>` |
| `AGY_WORKER_PROXY_URL` | *(unset)* | Local proxy URL probed when `AGY_WORKER_PROXY=auto` |

## Known Limitations

- **No peer-to-peer worker chat**: Unlike `/swarm`, OpenCode workers do not message each other directly; all coordination goes through Antigravity.
- **No mid-flight steering**: You cannot inject a new prompt into a running worker mid-step — cancel it (`task_cancel` or the panel's **Cancel** button) and resume with its `session_id`.
- **In-memory job list**: The Warband panel tracks jobs from the current MCP bridge process; restarting the MCP server clears the panel list (raw `.jsonl` / `.done.json` logs remain in `AGY_BRIDGE_LOG_DIR`).
- **Docker / WSL / `--attach` testing**: `local` mode is end-to-end tested via `selftest.mjs`; `docker`, `wsl`, and `--attach` modes depend on your local container/WSL permissions and path mappings.

---

## 中文说明

**OpenCode Warband（`opencode-worker`）** 是一个零运行时依赖的 Antigravity 插件：让 Antigravity 专注当**架构师 / 编排者**，把多文件编码、重构和跑测试外包给你自己的 **OpenCode CLI**（支持本机、Docker 容器、WSL 与跨容器 `--attach`），并自带实时侧边栏看板 **OpenCode Warband** 和 `/warband` 快捷指令。

### 与 Antigravity 原生 `/swarm` 的区别

两者都有侧边栏多任务面板，但定位完全不同：

| 维度 | Antigravity 原生 `/swarm` | `opencode-worker`（`/warband`） |
| :--- | :--- | :--- |
| **Worker 引擎与额度** | 原生 Antigravity 子 agent，消耗 Antigravity 自身模型与额度 | 外部 **OpenCode CLI**，使用**你自己的 Provider / 模型**（自有 API、本地模型等） |
| **协作方式** | **网状群聊**：成员在共享消息板上互相 `@mention` 自主讨论 | **星型派单**：Antigravity 单点拆解与验收，OpenCode worker 只领自包含任务单干活 |
| **运行拓扑** | 跟随 Antigravity 自身工作区 | 支持 **本机 / Docker 容器 / WSL / 跨容器 `--attach`** |
| **开销与上下文** | 每个成员跑完整 AGY 会话 | 后台零轮询等待（`.done.json` 唤醒）+ 结束自动抓 `git_summary`，省主模型 token |
| **适用场景** | 需要多角色来回碰撞的开放式任务（调研 + 编码 + 评审） | 主模型当架构师，把重体力编码/重构/测试外包给便宜或本地 OpenCode 模型 |

### 快速上手

1. **克隆到 Antigravity 插件目录**：
   ```bash
   git clone https://github.com/ghost7128/antigravity-opencode-worker.git ~/.gemini/config/plugins/opencode-worker
   ```
   *（Windows 路径：`C:\Users\<你的用户名>\.gemini\config\plugins\opencode-worker`）*
2. **让你的 Antigravity 自动按本机环境组装**：
   打开 Antigravity 直接说：
   > “帮我按本机环境配置并验证 `opencode-worker` 插件。”

   Antigravity 会按 `skills/opencode-worker-setup/SKILL.md` 自动探测 `node`、OpenCode CLI（或 Docker 容器 / WSL）、填好 `mcp_config.json` 并运行 `node server/selftest.mjs` 自检。
3. **启用与使用**：
   - 在 Antigravity Customizations 页面启用 **OpenCode Worker**。
   - **不敲指令也能用**：随时从右侧边栏 `+` 菜单或左侧全局边栏打开 **OpenCode Warband**，只要有派单就会实时刷新。
   - **快捷指令**：输入 `/warband <任务>` 可自动弹出看板、拆分子任务并开多个 `worktree` 并行施工。

### 已知局限

- **不支持 Worker 之间互聊**：与 `/swarm` 不同，OpenCode worker 之间没有共享群聊，所有协调都由 Antigravity 统一完成。
- **暂不支持中途插话纠偏**：运行中只能点击面板 **Cancel**（或 `task_cancel`）中止，再用原 `session_id` 重新派发续聊。
- **面板列表仅驻留内存**：重启 MCP 服务后看板会清空（历史 `.jsonl` 与 `.done.json` 日志仍保留在 `AGY_BRIDGE_LOG_DIR`）。
- **跨环境模式依赖宿主机配置**：`local` 模式已通过 `selftest.mjs` 端到端验证；`docker` / `wsl` / `--attach` 模式需确保容器权限与 `AGY_PATH_MAP` 路径映射正确。

## License

MIT
