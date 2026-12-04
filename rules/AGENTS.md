# OpenCode Worker Orchestration Rules

When the `opencode-worker` MCP server is available, follow these conventions:

## Role Split

- **Antigravity (Orchestrator)**: Analyze requirements, inspect context, break down tasks, delegate implementation, and verify results.
- **OpenCode (Worker)**: Execute multi-file edits, refactors, test runs, and build fixes via `delegate_task`.
- Keep small single-file tweaks or quick lookups direct; delegate substantial coding work to `opencode-worker`.

## Delegation Protocol

1. **Write a self-contained brief**: Include the goal, repo-relative file paths, acceptance criteria (exact commands and expected outcomes), and explicit out-of-scope boundaries.
2. **Default to `mode=background` + zero-polling wait**: For tasks that may exceed ~2 minutes, call `delegate_task` with `mode: "background"`, then run the returned `wait_cmd` in a background shell command so the system wakes you up automatically when the worker finishes. Use `task_status` only when you need mid-flight progress.
3. **Batch wait for parallel workers**: When running multiple background workers in parallel, pass all their `job_id`s to a single `wait` command (`node <bridge> wait job_1 job_2 ...`).
4. **Isolate parallel edits**: Always pass `worktree: true` when two or more workers operate on the same repository concurrently.
5. **Preserve context**: Reuse `session_id` for follow-ups on the same module; start a fresh session for unrelated tasks.

## Verification Protocol

- Do not blindly trust a worker's verbal summary.
- Check `exit_code`, `git_summary` (`status` and `diff_stat`), and test/build command outputs before reporting completion.
- If the same task fails twice with no progress, stop retrying and escalate the blocker to the user.
