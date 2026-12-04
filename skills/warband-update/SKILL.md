---
name: warband-update
description: Update the installed opencode-worker (OpenCode Warband) plugin to the latest GitHub release while preserving the user's customized mcp_config.json. Also triggered by the /warband-update slash command or the update pill in the Warband dashboard.
---

# Quick Update (`opencode-worker` / `/warband-update`)

Safely update the installed `opencode-worker` plugin without overwriting the user's local `mcp_config.json`.

## Steps

1. **Locate the installed plugin directory**:
   Usually `~/.gemini/config/plugins/opencode-worker` (Windows: `%USERPROFILE%\.gemini\config\plugins\opencode-worker`).
2. **Back up `mcp_config.json`**:
   Copy `<plugin-dir>/mcp_config.json` to a temporary backup file before touching anything.
3. **Update plugin files**:
   - **If `<plugin-dir>/.git` exists**:
     Run `git -C "<plugin-dir>" fetch origin` and update cleanly (stash or restore `mcp_config.json` after `git pull --ff-only`).
   - **If installed from a Release zip (no `.git`)**:
     Fetch the latest release zip from `https://github.com/ghost7128/antigravity-opencode-worker/releases/latest` (or `https://api.github.com/repos/ghost7128/antigravity-opencode-worker/releases/latest`), extract it to a temp dir, and copy all files **except `mcp_config.json`** into `<plugin-dir>`.
4. **Restore `mcp_config.json`** and remove the temporary backup.
5. **Verify**:
   Run `node "<plugin-dir>/server/test-runtimes.mjs"` to confirm the updated bridge loads cleanly.
6. **Reload**:
   Report the old → new version and remind the user to reload/reconnect the `opencode-worker` plugin in Antigravity Customizations so the new MCP server process takes effect.
