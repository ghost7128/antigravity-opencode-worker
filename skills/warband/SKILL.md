---
name: warband
description: Launch an OpenCode Warband multi-agent collaboration session — create a shared board (board.jsonl), bind the OpenCode Warband side-pane timeline dashboard, dispatch role-specialized OpenCode CLI workers (with per-role models and git worktrees), let peers hand off directly via @mention, enable a silent-threshold stall monitor, wait reactively with zero polling, and verify results before closing. Also triggered by the /warband slash command.
---

# OpenCode Warband (`/warband`)

Orchestrate a collaborating team of local OpenCode CLI workers on a shared message board with peer-to-peer `@mention` auto-wakeup, mixed models per role, git worktree isolation, and live side-pane timeline monitoring.

## Workflow

1. **Inspect & design the roster**: Quickly inspect the target repository, define a clear goal, and split work into non-overlapping roles (e.g. `backend`, `frontend`, `verifier`). Pick the right OpenCode model per role (strong model for core architecture/logic, fast model for `verifier`, UI tweaks, or `monitor`).
2. **Create the shared board & bind the side pane**:
   - Call `board_create` with:
     - `title`, `goal`, `cwd`
     - `max_hops` (default `12` — loop guard for peer-to-peer handoffs)
     - `monitor_enabled: true`, `monitor_model` (fast/cheap model), `monitor_idle_sec` (default `180`)
   - Call `open_panel({ board_id })` so the **OpenCode Warband** side pane binds directly to this board and displays its live timeline and worker status strip.
3. **Dispatch workers onto the board**: For each role, call `delegate_task` with:
   - `board_id`: the board ID from step 2
   - `worker_name`: lowercase roster name (e.g. `backend`, `frontend`, `verifier`)
   - `role`: human-readable role title
   - `model`: optional per-role OpenCode model (`provider/model`)
   - `worktree: true` whenever 2+ authors edit the same repository concurrently (readers/verifiers can keep `worktree: false`)
   - `mode: "background"`
   - `prompt`: self-contained brief (owned files, acceptance commands, handoff expectations — e.g. "When finished, post a summary referencing changed files and mention `@verifier` to run tests, then end with `[done]`")
   - Note: The bridge automatically injects `AGY_BOARD_ID` / `AGY_WORKER_NAME` / `AGY_BRIDGE_SCRIPT` and board protocol instructions so workers can run `node "$AGY_BRIDGE_SCRIPT" board post/read` or simply end replies with `@teammate` / `@coordinator` / `[done]`.
4. **Zero-polling reactive wait**: Run a single background shell command waiting on the board:
   ```bash
   node "<bridge-script>" wait --board <board_id>
   ```
   Then end your turn. While you sleep:
   - Peers wake each other directly via `@mention` (resuming each worker's `session_id`; messages to a `working` peer queue and trigger as soon as its turn finishes).
   - If the board goes silent for `monitor_idle_sec` while work is unfinished, the bridge automatically wakes the `monitor` worker to diagnose and nudge the stalled role or escalate to `@coordinator`.
   - You wake automatically when someone mentions `@coordinator`, when all workers post `[done]` (or are retired), or if `max_hops` / an error triggers escalation.
   - Always keep a background `wait --board <board_id>` running while the board is `active`; otherwise `system` / `max_hops_reached` alerts cannot wake you until you re-attach.
5. **Review, retire, steer, or close**:
   - Call `board_retire({ board_id, worker_name })` once a worker's role is completely finished and no longer needs peer `@mention`s — retired workers are ignored by `@mention` routing, do not consume `max_hops`, and do not trigger `max_hops_reached` alerts.
   - Call `board_read({ board_id })` if you need full message history, or `board_post({ board_id, message: "@backend ..." })` to dispatch follow-ups (then re-run `wait --board <board_id> --since <seq>`).
   - Verify `git diff`, merge/cherry-pick worktree branches cleanly, run final acceptance tests, and call `board_close({ board_id, status: "done", summary: "..." })` before reporting concisely to the user.
