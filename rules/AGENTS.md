# OpenCode Worker Orchestration Rules

When the `opencode-worker` MCP server is available, follow these conventions:

## Role Split

- **Antigravity (Orchestrator)**: Analyze requirements, inspect context, break down tasks, delegate implementation, and verify results.
- **OpenCode (Worker)**: Execute multi-file edits, refactors, test runs, and build fixes via `delegate_task`.
- Keep small single-file tweaks or quick lookups direct; delegate substantial coding work to `opencode-worker`.

## Delegation Protocol

1. **Write a self-contained brief**: Include the goal, repo-relative file paths, acceptance criteria (exact commands and expected outcomes), and explicit out-of-scope boundaries.
2. **Default to `mode=background` + zero-polling wait**: For tasks that may exceed ~2 minutes, call `delegate_task` with `mode: "background"`, then run the returned `wait_cmd` in a background shell command so the system wakes you up automatically when the worker finishes. Use `task_status` only when you need mid-flight progress.
3. **Use Shared Boards for multi-agent collaboration (`/warband`)**: For multi-role work where workers need shared context or peer handoffs, call `board_create`, bind the dashboard with `open_panel({ board_id })`, dispatch workers with `delegate_task({ board_id, worker_name, model, worktree, mode: "background", ... })`, and wait reactively with `node <bridge> wait --board <board_id>`.
4. **Batch wait for standalone parallel workers**: When running multiple standalone background workers without a board, pass all their `job_id`s to a single `wait` command (`node <bridge> wait job_1 job_2 ...`).
5. **Isolate parallel edits**: Always pass `worktree: true` when two or more authors edit the same repository concurrently.
6. **Preserve context**: Reuse `session_id` for follow-ups on the same module; start a fresh session for unrelated tasks.

## Verification Protocol

- Do not blindly trust a worker's verbal summary.
- Check `exit_code`, `git_summary` (`status` and `diff_stat`), and test/build command outputs before reporting completion.
- If the same task fails twice with no progress, stop retrying and escalate the blocker to the user.
