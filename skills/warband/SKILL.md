---
name: warband
description: Launch an OpenCode Warband session — open the OpenCode Warband side-pane dashboard, break the user's request into independent coding subtasks, dispatch parallel OpenCode CLI workers in isolated git worktrees, wait for them in a single zero-polling batch wait, and verify results before reporting. Also triggered by the /warband slash command.
---

# OpenCode Warband (`/warband`)

Orchestrate a parallel team of local OpenCode CLI workers with live side-pane monitoring.

## Workflow

1. **Open the dashboard**: Call `open_panel` on `opencode-worker` so the **OpenCode Warband** side pane is visible.
2. **Inspect & shard**: Quickly inspect the relevant files and split the user's request into independent, non-overlapping subtasks (clear file ownership so workers never collide).
3. **Dispatch in parallel**: For each subtask, call `delegate_task` with:
   - `mode: "background"`
   - `worktree: true` (whenever 2+ workers touch the same repo)
   - A concise `title` (shown on the Warband dashboard card)
   - A self-contained `prompt` (goal, repo-relative paths, acceptance commands, out-of-scope boundaries)
4. **Zero-polling batch wait**: Run a single background shell command waiting on all dispatched `job_id`s at once:
   ```bash
   node "<bridge-script>" wait <job_1> <job_2> ...
   ```
   Then end your turn so the system wakes you up automatically when all workers finish.
5. **Verify & integrate**: Inspect each worker's `exit_code`, `git_summary`, and test results. Merge or cherry-pick worktree branches cleanly, run final verification, and summarize the outcome concisely.
