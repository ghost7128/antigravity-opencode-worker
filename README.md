# OpenCode Warband (`opencode-worker`)

> **English** | [中文](#中文说明)

A zero-dependency [Antigravity](https://antigravity.dev) plugin that lets Antigravity act as an **architect / orchestrator** and delegate coding tasks, refactors, and test runs to your own **OpenCode CLI** workers (local, Docker, WSL, or remote `--attach`) — complete with a shared collaboration board, peer-to-peer `@mention` handoffs, a bridge-managed stall monitor, and the live **OpenCode Warband** side-pane dashboard. `/warband` launches a whole team; plain `delegate_task` still works exactly as before.

**Version:** `v0.9.0`

## Install It With One Sentence

Copy this single sentence into Antigravity and send it:

> Clone `https://github.com/ghost7128/antigravity-opencode-worker.git` into `~/.gemini/config/plugins/opencode-worker`, follow `skills/opencode-worker-setup/SKILL.md` to auto-configure `mcp_config.json` for my local OpenCode setup, and then run `node server/selftest.mjs` plus `node server/test-runtimes.mjs` to verify the plugin end to end.

That's the whole install. The agent clones the plugin, probes your `node` + `opencode` (or Docker / WSL / `--attach`) topology, writes the right `mcp_config.json`, and verifies the bridge before handing it back.

## Features

- **Zero runtime dependencies**: Pure Node.js (`>= 18`) MCP stdio server (`server/agy-opencode-bridge.mjs`, `v0.9.0`) + self-contained single-file MCP App (`server/panel.html`).
- **Shared collaboration board**: `board_create` opens a persistent `board.jsonl` under the bridge log dir; `board_post` / `board_read` / `board_close` manage the transcript, and the transcript is persisted to disk across bridge restarts.
- **Peer-to-peer `@mention` auto-wakeup**: Mentioning `@<worker>` wakes that worker immediately by resuming its OpenCode `session_id`; mentions that land while it is `working` are queued and replayed the moment its turn ends. `#seq` references, `[done]` completion tags, `@all` fan-out, and a `max_hops` loop guard keep handoffs bounded.
- **Bridge-managed silent-threshold stall monitor**: If the board goes quiet for `monitor_idle_sec` (default `180`) while work is unfinished, the bridge wakes a dedicated `monitor` worker (optionally on a cheap `monitor_model`) to identify the stalled role and post one actionable nudge — or `[no-action]` when everything is healthy.
- **Board-first timeline dashboard**: The side pane binds to a board with `open_panel({ board_id })`, switches between recent boards, shows a live worker status strip (state dot, model, queued count), renders `#seq` / `@author` / kind-badged timeline entries, and includes an inline composer whose `@mention` wakes workers directly.
- **Sync & zero-polling background modes**: Run short tasks synchronously or long tasks in `mode=background` with reactive wakeup via `wait_cmd` (supports batch waiting on multiple `job_id`s). Board mode adds `wait --board <board_id>` so the coordinator sleeps until `@coordinator` is mentioned, all workers post `[done]`, `max_hops` trips, or the board closes.
- **Automatic `git_summary` & worktree isolation**: Captures `branch`, `clean`, `git status --short`, and `git diff --stat` on completion; `worktree: true` isolates parallel authors, while `session_id` preserves context across delegations and wakeups.
- **Mixed per-role models**: Every worker (and the monitor) can use a different `provider/model` — strong models for core logic, fast/cheap models for verifiers, UI tweaks, and stall checks.
- **Multi-topology runtime (`AGY_RUNTIME`)**: Supports `local`, `docker` (`docker exec` + `AGY_PATH_MAP`), `wsl` (Windows AGY + WSL OpenCode), and `AGY_OPENCODE_ATTACH` (container-to-container over a shared network).
- **Self-assembling setup & updater skills**: `skills/opencode-worker-setup/SKILL.md` configures a new machine and runs `selftest.mjs`; `skills/warband-update/SKILL.md` (`/warband-update`) updates the plugin without clobbering your customized `mcp_config.json`.

## How It Differs from Antigravity `/swarm`

Both provide a side-pane multi-worker UI, but the engine and coordination guardrails differ:

| Dimension | Antigravity `/swarm` | `opencode-worker` (`/warband`) |
| :--- | :--- | :--- |
| **Worker engine & quota** | Native Antigravity subagents using Antigravity's built-in models/quota | External **OpenCode CLI** workers using **your own providers/models** (BYO API, local models, etc.) |
| **Collaboration model** | **Mesh**: peers `@mention` and discuss autonomously on a shared board | **Board-mediated mesh**: shared `board.jsonl` with `@mention` auto-wakeup, plus `max_hops` guardrails, a stall monitor, and coordinator oversight |
| **Execution topology** | Antigravity's own workspace | **Local**, **Docker container**, **WSL**, or **container-to-container (`--attach`)** |
| **Cost & context profile** | Full Antigravity agent loop per worker | Zero-polling board/job wait + compact status briefings + auto `git_summary`; per-role and monitor models can be cheap/fast |
| **Best for** | Open-ended multi-role collaboration (researcher + coder + reviewer) | Mixed-model teams working a shared board while Antigravity stays architect and final verifier |

## Quick Start

1. **Install the plugin** into your Antigravity plugins directory:
   ```bash
   git clone https://github.com/ghost7128/antigravity-opencode-worker.git ~/.gemini/config/plugins/opencode-worker
   ```
   *(Windows: `C:\Users\<You>\.gemini\config\plugins\opencode-worker`)*
2. **Let Antigravity assemble it for your environment** — paste the one-sentence prompt from [Install It With One Sentence](#install-it-with-one-sentence) (or simply ask: *"Help me set up and verify the `opencode-worker` plugin for my OpenCode setup."*). Antigravity follows `skills/opencode-worker-setup/SKILL.md` to detect your `node` + `opencode` (or Docker/WSL) environment, configure `mcp_config.json`, and run `node server/selftest.mjs`.
3. **Enable & use**:
   - Enable **OpenCode Worker** in Antigravity Customizations.
   - Open the **OpenCode Warband** panel from the side pane `+` menu (or left sidebar) anytime — no slash command required.
   - Optionally type `/warband <task>` to create a board, bind the dashboard, and dispatch parallel `worktree` workers with per-role models.

## Shared Collaboration Board

`/warband` turns the old hub-and-spoke flow into a shared board that both Antigravity and every OpenCode worker can read and write:

| MCP tool | What it does |
| :--- | :--- |
| `board_create` | Creates a board (`title`, `goal`, `cwd`, optional `board_id`, `max_hops`, `monitor_enabled`, `monitor_model`, `monitor_idle_sec`) and returns `board_id` + a zero-polling `wait_cmd`. |
| `board_post` | Posts `message` as `from` (default `coordinator`) with `kind` = `message` \| `brief` \| `done` \| `system`. Any `@name` is routed as a wakeup. |
| `board_read` | Returns board metadata, worker roster states, and messages, with `since_seq` and `limit` filters (default 50). |
| `board_close` | Marks the board `done` or `cancelled`, stops its watcher and monitor timers, and optionally posts a closing `summary`. |
| `open_panel` | Opens the dashboard and, when given `board_id`, binds it explicitly to that board. |

### Peer-to-peer handoffs

- **Immediate wakeup** — A `@mention` of a roster name resumes that worker's stored `session_id` with the new board context and recent transcript.
- **Busy queueing** — Mentions sent to a `working` peer are appended to its `pending_queue` instead of interleaving edits; they fire automatically when its current turn finishes. The panel shows the queue count as `+N`.
- **`#seq` references** — Messages are numbered per board; workers are instructed to reference prior posts (e.g. `#12`) so the transcript stays auditable.
- **`[done]` tags** — A `[done]` anywhere in a message marks that worker `done` and sets the message kind to `done`. When every non-monitor worker is done, the bridge posts an `all_done` wakeup and stops the monitor.
- **`max_hops` loop guard** — Peer-to-peer handoffs increment `total_hops` (default ceiling `6`). At the limit the bridge stops routing, posts a `system` warning, and wakes `@coordinator` so a human or the orchestrator can break the loop.
- **`@coordinator` / `@all`** — `@coordinator` writes a wakeup signal consumed by `wait --board`; `@all` fans out to every non-monitor worker except the sender. Self-mentions are ignored; names are normalized to lowercase `[a-z0-9_-]` (max 32 chars), and `all`, `coordinator`, `user`, `system` are reserved.
- **Fallback auto-post** — If a worker never calls the CLI during its turn, the bridge posts its final reply (last ~1400 chars) to the board automatically, so handoffs still flow.

### Stall monitor

The monitor is bridge-managed, not an extra prompt you have to write:

- Enabled by default (`monitor_enabled: true`); set `monitor_model` to a fast/cheap `provider/model` and `monitor_idle_sec` to tune sensitivity (default `180` seconds of board silence).
- It only fires while work is unfinished. It receives the roster, idle times, queued counts, and recent transcript, then posts **one** short message naming the worker who can unstick the job — or `@coordinator` when orchestration/human input is required.
- Healthy silence is suppressed: replying with `[no-action]` (substring match) posts nothing. The check count and `watching` / `checking` / `stopped` state appear in the panel and in `board_read`.

### Board CLI (for workers and humans)

```bash
# Post as a worker (env auto-fills board + sender inside a board worker)
node "$AGY_BRIDGE_SCRIPT" board post --from verifier "@backend fix #12, then [done]"

# Read the transcript (default 40 messages) or machine-readable JSON
node "$AGY_BRIDGE_SCRIPT" board read --since 12 --limit 20
node "$AGY_BRIDGE_SCRIPT" board read --json

# Zero-polling coordinator wait: returns on @coordinator mention / all [done] / max_hops / close
node "<bridge-script>" wait --board wb_44df6f90 --since 20 --timeout 3600
```

Board files live at `<AGY_BRIDGE_LOG_DIR>/boards/<board_id>/`:

```text
boards/<board_id>/
├── meta.json      # title, goal, status, roster, hops, monitor state
├── board.jsonl    # append-only transcript (one JSON record per line)
└── wakeup.json    # latest coordinator wakeup signal
```

Workers automatically receive `AGY_BOARD_ID`, `AGY_BOARD_DIR` (path-mapped for Docker/WSL), `AGY_WORKER_NAME`, `AGY_BRIDGE_SCRIPT` (path-mapped), and `AGY_BRIDGE_LOG_DIR`.

## OpenCode Warband Dashboard

- **Board-first layout** — The header shows the active board title, status, `working / waiting / done / error` counts, repo name, `hops N/max`, and a monitor pill.
- **Board switcher** — A dropdown lists recent boards (most recently active first) so you can jump between sessions without leaving the pane.
- **`Timeline` tab** — The default tab renders the `board.jsonl` transcript with `#seq` tags, author pills, kind badges (`brief`, `done`, `system`, `monitor`), and timestamps.
- **Live worker status strip** — One chip per worker with a colored state dot, `@name`, active model, and queued-mention count; click a chip to inspect that worker's card.
- **Inline composer** — Post to the board as `user` without leaving the panel. Quick-mention buttons insert `@worker` / `@all`; the bridge routes the mention and wakes the target immediately. A `#seq` reference in the text is fine too.
- **Worker cards** — Live output tail, recent tool actions, session/board job IDs, and inline **Steer** / **Cancel** actions. Clicking a modified file opens it.
- **Model switcher & update pill** — Switch the default OpenCode model for new delegations, or jump to `/warband-update` when a newer release is detected.

## Models, Isolation & Backward Compatibility

- **Per-role models** — `delegate_task({ board_id, worker_name, model: "provider/model" })` pins a model per worker; omitted models inherit `AGY_BRIDGE_MODEL` / the active panel selection / the OpenCode default.
- **Worktree isolation & board caveat** — Use `worktree: true` for every concurrent author in the same repo; verifiers and readers can stay `worktree: false`. A board wakeup resumes the worker's session in the base repository `cwd` and does **not** recreate its worktree, so uncommitted worktree changes are not visible after a wakeup. Commit/push before handing off, or keep workers that expect `@mention` wakeups on `worktree: false`.
- **Standalone `delegate_task` is unchanged** — `board_id` and `worker_name` are optional. Without a board you get the same sync/background jobs, `task_status`, `task_cancel`, `task_steer`, batch `wait <job_id...>`, and `git_summary` as before. Boards are additive.

## Directory Structure

```text
opencode-worker/
├── plugin.json                         # Antigravity plugin manifest
├── mcp_config.json                     # MCP server config template (uses ${PLUGIN_ROOT})
├── README.md
├── LICENSE
├── assets/
│   └── logo.svg                        # Ork Mekboy icon
├── rules/
│   └── AGENTS.md                       # Orchestrator delegation & verification rules
├── skills/
│   ├── opencode-worker-setup/
│   │   └── SKILL.md                    # Guided self-assembly skill
│   ├── warband/
│   │   └── SKILL.md                    # /warband multi-agent board workflow
│   └── warband-update/
│       └── SKILL.md                    # /warband-update safe plugin updater
└── server/
    ├── agy-opencode-bridge.mjs         # Zero-dependency MCP bridge + board CLI (v0.9.0)
    ├── board-store.mjs                 # board.jsonl persistence, mentions, refs, wakeups
    ├── panel.html                      # Self-contained OpenCode Warband side-pane UI
    ├── selftest.mjs                    # End-to-end smoke test
    ├── test-board.mjs                  # Board tools, wakeups, monitor, panel binding tests
    └── test-runtimes.mjs               # Local/Docker/WSL command-builder tests
```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `OPENCODE_CLI` | auto-detected | Explicit path to `opencode` / `opencode-cli` binary |
| `AGY_BRIDGE_CWD` | `process.cwd()` | Default working directory for delegated tasks and boards |
| `AGY_BRIDGE_MODEL` | OpenCode default | Default model (`provider/model` or `provider/model#variant`) |
| `AGY_BRIDGE_AGENT` | OpenCode default | Default OpenCode agent name (e.g. `build`, `plan`) |
| `AGY_BRIDGE_MAX_CHARS` | `16000` | Max output characters returned per call |
| `AGY_BRIDGE_TIMEOUT_MS` | `900000` | Default sync timeout in milliseconds |
| `AGY_BRIDGE_LOG_DIR` | `<tmpdir>/agy-opencode-bridge` | Directory for `.jsonl` logs, `.done.json` markers, and `boards/<board_id>/` |
| `AGY_RUNTIME` | `local` | `local` \| `docker` \| `wsl` (auto-inferred from `AGY_DOCKER_CONTAINER` / `AGY_WSL_DISTRO`) |
| `AGY_DOCKER_CONTAINER` | *(unset)* | Container name/ID for `docker exec` |
| `AGY_DOCKER_BIN` | `docker` | Custom Docker CLI binary path |
| `AGY_WSL_DISTRO` | *(default distro)* | WSL distro name for Windows AGY + WSL OpenCode |
| `AGY_PATH_MAP` | *(unset)* | Host-to-remote path mapping (`hostPath=remotePath`, e.g. `/mnt/data/projects=/workspace`) |
| `AGY_OPENCODE_ATTACH` | *(unset)* | OpenCode server URL passed to `--attach` (ideal for container-to-container setups) |
| `AGY_WORKER_PROXY` | `auto` | Worker egress policy: `auto` \| `direct` \| `inherit` \| `<proxy-url>` |
| `AGY_WORKER_PROXY_URL` | *(unset)* | Local proxy URL probed when `AGY_WORKER_PROXY=auto` |

`AGY_BOARD_ID`, `AGY_BOARD_DIR`, `AGY_WORKER_NAME`, `AGY_BRIDGE_SCRIPT`, and `AGY_BRIDGE_LOG_DIR` are injected into board workers by the bridge — you do not set them manually.

## Testing

```bash
node server/selftest.mjs        # bridge startup + sync/background delegation + CLI wait
node server/test-board.mjs      # board tools, @mention wakeups, max_hops, monitor, panel binding
node server/test-runtimes.mjs   # local/docker/wsl command builders
```

## Known Limitations

- **Peer handoffs are bridge-mediated, not free chat**: each `@mention` resumes the target worker's session and consumes a turn; peers cannot stream messages into a running turn. Busy targets queue messages, and `max_hops` pauses auto-routing to wake `@coordinator`.
- **The stall monitor costs tokens**: each check is a real OpenCode turn on `monitor_model` (or the active model). It only runs after `monitor_idle_sec` of board silence while work is unfinished, and stays silent on `[no-action]`.
- **Steering restarts the CLI turn**: `task_steer` cancels the running `opencode run` process and immediately resumes its `session_id` with your new instruction (OpenCode CLI does not accept mid-turn stdin injection).
- **Board storage is local to one host**: `boards/<board_id>/` lives under `AGY_BRIDGE_LOG_DIR`. Docker/WSL workers reach it through `AGY_PATH_MAP`; there is no multi-host replication.
- **Cross-environment live testing**: Path mapping and command builders for `docker` and `wsl` are covered by unit tests (`node server/test-runtimes.mjs`), while live end-to-end execution depends on your host's Docker/WSL permissions and mounts.

## License

MIT

---

## 中文说明

**OpenCode Warband（`opencode-worker`）** 是一个零运行时依赖的 Antigravity 插件：让 Antigravity 专注当**架构师 / 编排者**，把多文件编码、重构和跑测试外包给你自己的 **OpenCode CLI**（支持本机、Docker 容器、WSL 与跨容器 `--attach`）。v0.9.0 带来**共享协作看板**、**成员之间 `@mention` 自动唤醒**、**桥接层托管的静默停滞监控**，以及全新的 **OpenCode Warband** 侧边栏看板。`/warband` 可以拉起一整支队伍；原来的单发 `delegate_task` 用法完全不变。

**版本：**`v0.9.0`

### 用这句话喊你的 Agent 安装这个插件

把下面这一整句话直接复制给 Antigravity 发送即可：

> 请把 `https://github.com/ghost7128/antigravity-opencode-worker.git` 克隆到 `~/.gemini/config/plugins/opencode-worker`，然后按照 `skills/opencode-worker-setup/SKILL.md` 自动探测我的 OpenCode 环境并填好 `mcp_config.json`，最后运行 `node server/selftest.mjs` 和 `node server/test-runtimes.mjs` 完成端到端验证。

一句话完成安装：Agent 会克隆插件、探测你的 `node` + `opencode`（或 Docker / WSL / `--attach`）拓扑、写入正确的 `mcp_config.json`，并在交付前跑完验证。

### 核心特性

- **零运行时依赖**：纯 Node.js（`>= 18`）MCP stdio 服务（`server/agy-opencode-bridge.mjs`，`v0.9.0`）+ 单文件自包含 MCP App（`server/panel.html`）。
- **共享协作看板**：`board_create` 在桥接日志目录下建立持久化 `board.jsonl`；`board_post` / `board_read` / `board_close` 管理消息流；消息记录持久化到磁盘，桥接重启后仍可读取。
- **成员间 `@mention` 自动唤醒**：`@<worker>` 会立即复用该 worker 的 OpenCode `session_id` 唤醒它；若它正在 `working`，消息进入队列，当前回合结束后立刻续跑。`#seq` 引用、`[done]` 完成标记、`@all` 广播与 `max_hops` 循环保护共同约束交接范围。
- **桥接层静默停滞监控**：看板在仍有未完成工作时静默超过 `monitor_idle_sec`（默认 `180` 秒），桥接会唤醒专用 `monitor` worker（可用便宜的 `monitor_model`），定位卡住的角色并发一条可执行提醒；一切正常则回 `[no-action]`，不发消息。
- **Board-first 时间线看板**：侧边栏通过 `open_panel({ board_id })` 显式绑定看板，支持切换最近看板、实时 worker 状态条（状态点、模型、队列数）、带 `#seq` / `@作者` / 类型徽章的 `Timeline` 时间线，以及内嵌发帖框（`@mention` 会直接唤醒 worker）。
- **同步与零轮询后台模式**：短任务可同步跑，长任务用 `mode=background` 配合 `wait_cmd` 响应式唤醒（支持一次等待多个 `job_id`）。看板模式额外提供 `wait --board <board_id>`，直到 `@coordinator` 被提及、全部 `[done]`、触发 `max_hops` 或看板关闭才唤醒协调者。
- **自动 `git_summary` 与 worktree 隔离**：任务结束自动抓取 `branch`、`clean`、`git status --short`、`git diff --stat`；`worktree: true` 隔离并行作者，`session_id` 保持上下文连续。
- **按角色混用模型**：每个 worker（包括 monitor）都可指定不同的 `provider/model` —— 核心逻辑用强模型，验收、UI 微调和停滞检查用快而便宜的模型。
- **多拓扑运行时（`AGY_RUNTIME`）**：支持 `local`、`docker`（`docker exec` + `AGY_PATH_MAP`）、`wsl`（Windows AGY + WSL OpenCode）以及 `AGY_OPENCODE_ATTACH`（共享网络下的跨容器）。
- **自组装与安全更新技能**：`skills/opencode-worker-setup/SKILL.md` 负责新机器配置与 `selftest.mjs` 自检；`skills/warband-update/SKILL.md`（`/warband-update`）在保留你自定义 `mcp_config.json` 的前提下更新插件。

### 与 Antigravity 原生 `/swarm` 的区别

两者都有侧边栏多任务面板，但执行引擎与协作约束方式不同：

| 维度 | Antigravity 原生 `/swarm` | `opencode-worker`（`/warband`） |
| :--- | :--- | :--- |
| **Worker 引擎与额度** | 原生 Antigravity 子 agent，消耗 Antigravity 自身模型与额度 | 外部 **OpenCode CLI**，使用**你自己的 Provider / 模型**（自有 API、本地模型等） |
| **协作方式** | **网状群聊**：成员在共享消息板上互相 `@mention` 自主讨论 | **共享看板驱动的网状协作**：`board.jsonl` + `@mention` 自动唤醒，并带 `max_hops` 保护、停滞监控与协调者兜底 |
| **运行拓扑** | 跟随 Antigravity 自身工作区 | 支持 **本机 / Docker 容器 / WSL / 跨容器 `--attach`** |
| **开销与上下文** | 每个成员跑完整 AGY 会话 | 看板/任务零轮询等待 + 紧凑状态简报 + 结束自动抓 `git_summary`；按角色与 monitor 都可用便宜模型 |
| **适用场景** | 需要多角色自由碰撞的开放式任务（调研 + 编码 + 评审） | 多模型团队在看板上协作，同时让 Antigravity 保持架构师与最终验收者角色 |

### 快速上手

1. **克隆到 Antigravity 插件目录**：
   ```bash
   git clone https://github.com/ghost7128/antigravity-opencode-worker.git ~/.gemini/config/plugins/opencode-worker
   ```
   *（Windows 路径：`C:\Users\<你的用户名>\.gemini\config\plugins\opencode-worker`）*
2. **让你的 Antigravity 自动按本机环境组装**：直接粘贴上面的[「用这句话喊你的 Agent 安装这个插件」](#用这句话喊你的-agent-安装这个插件)，或者简单说：
   > “帮我按本机环境配置并验证 `opencode-worker` 插件。”

   Antigravity 会按 `skills/opencode-worker-setup/SKILL.md` 自动探测 `node`、OpenCode CLI（或 Docker 容器 / WSL）、填好 `mcp_config.json` 并运行 `node server/selftest.mjs` 自检。
3. **启用与使用**：
   - 在 Antigravity Customizations 页面启用 **OpenCode Worker**。
   - **不敲指令也能用**：随时从右侧边栏 `+` 菜单或左侧全局边栏打开 **OpenCode Warband**，活动看板的消息与成员状态会实时刷新。
   - **快捷指令**：输入 `/warband <任务>` 可自动建看板、绑定侧边栏并开多个 `worktree` 并行施工；每个角色可指定不同模型。

### 共享协作看板

`/warband` 把原来的星型派单升级为 Antigravity 与所有 OpenCode worker 都能读写的共享看板：

| MCP 工具 | 作用 |
| :--- | :--- |
| `board_create` | 创建看板（`title`、`goal`、`cwd`，可选 `board_id`、`max_hops`、`monitor_enabled`、`monitor_model`、`monitor_idle_sec`），返回 `board_id` 与零轮询 `wait_cmd`。 |
| `board_post` | 以 `from`（默认 `coordinator`）发消息，`kind` 为 `message` \| `brief` \| `done` \| `system`；正文中的 `@name` 会触发唤醒路由。 |
| `board_read` | 返回看板元数据、worker 名单状态与消息，支持 `since_seq` 和 `limit`（默认 50 条）。 |
| `board_close` | 将看板置为 `done` 或 `cancelled`，停止 watcher 与 monitor 计时器，并可附带 `summary` 收尾。 |
| `open_panel` | 打开看板面板；传入 `board_id` 时显式绑定到该看板。 |

#### 成员间交接机制

- **即时唤醒**：`@mention` 某个成员名，会带着新消息与近期看板上下文复用其 `session_id` 续跑。
- **忙碌排队**：发给正在 `working` 成员的提及不会打断其回合，而是进入 `pending_queue`，当前回合结束立即执行；面板以 `+N` 显示队列长度。
- **`#seq` 引用**：消息按看板递增编号，worker 被要求引用先前帖子（如 `#12`），保证交接链可追溯。
- **`[done]` 标记**：消息中出现 `[done]` 会把该 worker 标记为 `done`，消息类型也记为 `done`；所有非 monitor 成员都 `[done]` 后，桥接写入 `all_done` 唤醒并停止监控。
- **`max_hops` 循环保护**：成员间交接会累加 `total_hops`（默认上限 `6`）。到达上限后桥接停止继续路由，发一条 `system` 警告并唤醒 `@coordinator`，由人或编排者介入。
- **`@coordinator` / `@all`**：`@coordinator` 写入唤醒信号供 `wait --board` 消费；`@all` 广播给除发送者外的所有成员。自我提及会被忽略；成员名规范为小写 `[a-z0-9_-]`（最长 32 字符），`all`、`coordinator`、`user`、`system` 为保留名。
- **兜底自动发帖**：若 worker 整个回合都没调用 CLI，桥接会把它的最终回复（末约 1400 字符）自动发到看板，交接不会断链。

#### 停滞监控

监控由桥接托管，不需要你额外写提示词：

- 默认开启（`monitor_enabled: true`）；`monitor_model` 可指定快而便宜的 `provider/model`，`monitor_idle_sec` 控制灵敏度（默认看板静默 `180` 秒）。
- 只在仍有未完成工作时触发。它会收到名单、空闲时长、队列数与近期 transcript，然后只发**一条**点名提醒，指出能解开卡点的具体 `@worker`；需要编排者或人工介入时则 `@coordinator`。
- 健康静默不会刷屏：回复包含 `[no-action]`（子串匹配）即不发布任何消息。检查次数与 `watching` / `checking` / `stopped` 状态会显示在面板与 `board_read` 中。

#### 看板命令行（worker 与人工都可用）

```bash
# 以 worker 身份发帖（看板 worker 内环境变量已自动填好看板与发送者）
node "$AGY_BRIDGE_SCRIPT" board post --from verifier "@backend 修一下 #12，完成后 [done]"

# 读取消息流（默认 40 条）或输出 JSON
node "$AGY_BRIDGE_SCRIPT" board read --since 12 --limit 20
node "$AGY_BRIDGE_SCRIPT" board read --json

# 协调者零轮询等待：@coordinator 被提及 / 全部 [done] / max_hops / 看板关闭时返回
node "<bridge-script>" wait --board wb_44df6f90 --since 20 --timeout 3600
```

看板文件位于 `<AGY_BRIDGE_LOG_DIR>/boards/<board_id>/`：

```text
boards/<board_id>/
├── meta.json      # 标题、目标、状态、名单、跳数、监控状态
├── board.jsonl    # 仅追加的消息流（每行一条 JSON）
└── wakeup.json    # 最近一次协调者唤醒信号
```

worker 会自动获得 `AGY_BOARD_ID`、`AGY_BOARD_DIR`（Docker/WSL 下自动做路径映射）、`AGY_WORKER_NAME`、`AGY_BRIDGE_SCRIPT`（自动路径映射）与 `AGY_BRIDGE_LOG_DIR`。

### OpenCode Warband 看板

- **Board-first 布局**：顶部显示当前看板标题、状态、`working / waiting / done / error` 计数、仓库名、`hops N/max` 与监控状态标签。
- **看板切换器**：下拉列出最近的看板（按活跃时间排序），不离开侧边栏即可切换会话。
- **`Timeline` 时间线**：默认标签页，以 `#seq`、作者标签、类型徽章（`brief`、`done`、`system`、`monitor`）和时间戳渲染 `board.jsonl`。
- **实时 worker 状态条**：每个 worker 一个状态芯片，含状态点、`@名字`、当前模型和待处理提及数；点击芯片查看该 worker 详情卡。
- **内嵌发帖框**：不离开面板即可用 `user` 身份发帖。快捷按钮插入 `@worker` / `@all`，桥接会立即路由并唤醒目标；正文里写 `#seq` 也能正常引用。
- **Worker 卡片**：实时输出尾部、近期工具动作、会话/看板任务 ID，以及内嵌 **Steer**（纠偏）/ **Cancel**（取消）；点击被修改的文件可直接打开。
- **模型切换与更新提示**：切换后续派单的默认 OpenCode 模型；检测到新版本时可直接跳到 `/warband-update`。

### 模型、隔离与向后兼容

- **按角色指定模型**：`delegate_task({ board_id, worker_name, model: "provider/model" })` 可为每个 worker 固定模型；不填则继承 `AGY_BRIDGE_MODEL` / 面板当前选择 / OpenCode 默认值。
- **worktree 隔离与看板注意事项**：同一仓库的多个并行作者务必使用 `worktree: true`，只读的验收者可以保持 `worktree: false`。但看板唤醒会在基础仓库 `cwd` 中复用原会话，**不会**重建 worktree，因此未提交的 worktree 改动在唤醒后不可见；请在交接前提交/推送，或让需要接收 `@mention` 唤醒的 worker 保持 `worktree: false`。
- **单发 `delegate_task` 完全兼容**：`board_id` 与 `worker_name` 都是可选项。不使用看板时，同步/后台任务、`task_status`、`task_cancel`、`task_steer`、批量 `wait <job_id...>` 与 `git_summary` 的行为和以前一致，看板只是新增能力。

### 目录结构

```text
opencode-worker/
├── plugin.json                         # Antigravity 插件清单
├── mcp_config.json                     # MCP 配置模板（使用 ${PLUGIN_ROOT}）
├── README.md
├── LICENSE
├── assets/
│   └── logo.svg                        # 兽人技师图标
├── rules/
│   └── AGENTS.md                       # 编排者派单与验收规则
├── skills/
│   ├── opencode-worker-setup/
│   │   └── SKILL.md                    # 引导式自组装技能
│   ├── warband/
│   │   └── SKILL.md                    # /warband 多智能体看板流程
│   └── warband-update/
│       └── SKILL.md                    # /warband-update 安全更新技能
└── server/
    ├── agy-opencode-bridge.mjs         # 零依赖 MCP 桥接 + 看板 CLI（v0.9.0）
    ├── board-store.mjs                 # board.jsonl 持久化、提及/引用解析、唤醒信号
    ├── panel.html                      # 自包含 OpenCode Warband 侧边栏 UI
    ├── selftest.mjs                    # 端到端冒烟测试
    ├── test-board.mjs                  # 看板工具、唤醒、监控、面板绑定测试
    └── test-runtimes.mjs               # 本机/Docker/WSL 命令拼接测试
```

### 环境变量

| 变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `OPENCODE_CLI` | 自动探测 | `opencode` / `opencode-cli` 可执行文件的显式路径 |
| `AGY_BRIDGE_CWD` | `process.cwd()` | 派单任务与看板的默认工作目录 |
| `AGY_BRIDGE_MODEL` | OpenCode 默认 | 默认模型（`provider/model` 或 `provider/model#variant`） |
| `AGY_BRIDGE_AGENT` | OpenCode 默认 | 默认 OpenCode agent 名（如 `build`、`plan`） |
| `AGY_BRIDGE_MAX_CHARS` | `16000` | 单次调用返回的最大输出字符数 |
| `AGY_BRIDGE_TIMEOUT_MS` | `900000` | 同步派单默认超时（毫秒） |
| `AGY_BRIDGE_LOG_DIR` | `<tmpdir>/agy-opencode-bridge` | `.jsonl` 日志、`.done.json` 标记与 `boards/<board_id>/` 所在目录 |
| `AGY_RUNTIME` | `local` | `local` \| `docker` \| `wsl`（可由 `AGY_DOCKER_CONTAINER` / `AGY_WSL_DISTRO` 推断） |
| `AGY_DOCKER_CONTAINER` | *（未设置）* | `docker exec` 使用的容器名/ID |
| `AGY_DOCKER_BIN` | `docker` | 自定义 Docker CLI 路径 |
| `AGY_WSL_DISTRO` | *（默认发行版）* | Windows AGY + WSL OpenCode 使用的发行版名 |
| `AGY_PATH_MAP` | *（未设置）* | 宿主机到远端路径映射（`hostPath=remotePath`，如 `/mnt/data/projects=/workspace`） |
| `AGY_OPENCODE_ATTACH` | *（未设置）* | 传给 `--attach` 的 OpenCode 服务地址（适合容器到容器） |
| `AGY_WORKER_PROXY` | `auto` | Worker 出网策略：`auto` \| `direct` \| `inherit` \| `<proxy-url>` |
| `AGY_WORKER_PROXY_URL` | *（未设置）* | `AGY_WORKER_PROXY=auto` 时探测的本地代理地址 |

`AGY_BOARD_ID`、`AGY_BOARD_DIR`、`AGY_WORKER_NAME`、`AGY_BRIDGE_SCRIPT`、`AGY_BRIDGE_LOG_DIR` 由桥接自动注入看板 worker，无需手动设置。

### 测试

```bash
node server/selftest.mjs        # 桥接启动 + 同步/后台派单 + CLI wait
node server/test-board.mjs      # 看板工具、@mention 唤醒、max_hops、监控、面板绑定
node server/test-runtimes.mjs   # 本机/Docker/WSL 命令拼接
```

### 已知局限

- **成员交接由桥接中转，不是自由群聊**：每次 `@mention` 都会复用目标会话并消耗一个回合，无法向正在运行的回合中途注入消息；忙碌成员采用排队，`max_hops` 到达后会暂停自动路由并唤醒 `@coordinator`。
- **停滞监控会消耗 token**：每次检查都是 `monitor_model`（或当前模型）的一次真实 OpenCode 回合，只在看板静默超过 `monitor_idle_sec` 且仍有未完成工作时触发，`[no-action]` 时保持静默。
- **纠偏通过重启回合实现**：`task_steer` 会自动中止当前 `opencode run` 并复用原 `session_id` 带着新指令续跑（OpenCode CLI 本身不支持回合中途从 stdin 注入文本）。
- **看板存储局限于单机**：`boards/<board_id>/` 位于 `AGY_BRIDGE_LOG_DIR` 下，Docker/WSL worker 通过 `AGY_PATH_MAP` 访问；不做多机复制。
- **跨环境实机依赖**：`docker` / `wsl` 的路径映射与命令拼接已覆盖单元测试（`node server/test-runtimes.mjs`），实机运行仍需确保宿主机容器权限与 `AGY_PATH_MAP` 挂载一致。

## License

MIT
