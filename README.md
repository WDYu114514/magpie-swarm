# Magpie Swarm (`magpie-swarm`)

**English** | [简体中文](./README.zh-CN.md)

An Antigravity plugin that enables Antigravity (both standalone and alongside native `/swarm`) to discover local [Magpie](https://usemagpie.ai) gateway models/quotas and run one-shot subagents or parallel multi-model swarm workers on any local Magpie gateway model.

## Installation

Clone directly into your Antigravity global plugins directory:

```sh
git clone https://github.com/WDYu114514/magpie-swarm.git ~/.gemini/config/plugins/magpie-swarm
```

On Windows PowerShell:

```powershell
git clone https://github.com/WDYu114514/magpie-swarm.git "$HOME\.gemini\config\plugins\magpie-swarm"
```

## Architecture

- **`plugin.json` / `assets/logo.svg`**: Plugin manifest and icon.
- **`mcp_config.json`**: Registers the zero-dependency stdio MCP server (`node`) resolved dynamically via `PLUGIN_ROOT`, CWD, or `~/.gemini/config/plugins/magpie-swarm/server/index.mjs`.
- **`server/index.mjs`**: MCP tool registry exposing 11 tools over stdio JSON-RPC 2.0 (`server/protocol.mjs`).
- **`server/native-models.mjs`**: Antigravity built-in Gemini model catalog (`antigravity/inherit`, `antigravity/pro`, `antigravity/flash`, `antigravity/flash_lite`) for hybrid routing.
- **`server/presets.mjs`**: Persistent default & per-role model presets (`presets.json`) shared between the MCP server and the Sidebar UI.
- **`server/magpie-client.mjs`**: HTTP client for `/api/hello`, `/v1/models`, `/v1/magpie/quotas`, `/v1/magpie/route`, and `/v1/chat/completions` (with `X-Magpie-Session` tracking and quota-error classification).
- **`server/worker-tools.mjs`**: Workspace-sandboxed tools for workers (`read_file`, `list_dir`, `search_text`, `post_board`, `read_board`, plus `write_file`, `edit_file`, `run_command` in `readwrite` mode).
- **`server/swarm-manager.mjs`**: Parallel swarm runtime, persistent `board.jsonl` + `members.json` + per-worker conversation state, `@mention` routing, event-driven waiting, git `worktree` isolation, and hot model switching.
- **`sidecars/magpie_board/`**: Antigravity Sidebar UI (Sidecar) with provider-grouped model dropdowns, role presets, quota overview, worker management with inline model hot-swap, and live board composer.
- **`skills/magpie-swarm/SKILL.md` & `rules/AGENTS.md`**: Agent guidance for choosing models, quotas, isolation modes, and quota fallback.

## Sidebar UI (Sidecar)

Open the **Magpie Swarm** sidecar panel in Antigravity to:
- Pick default subagent & per-role models (`architect`, `coder`, `reviewer`, `researcher`, or custom roles) using provider-grouped dropdowns annotated with remaining quota.
- Save presets to `presets.json` or click **Send to Chat** (`发送配模到对话`) to push your chosen mapping directly into the active conversation.
- Create swarms, launch workers with 1-click role preset chips, monitor steps/tokens/actual routed upstream, hot-swap models inline, and chat on the live swarm board.

## MCP Tools

| Tool | Purpose |
|---|---|
| `magpie_models` | List local Magpie gateway models and remaining provider quotas. |
| `magpie_subagent_run` | Run a one-shot subagent on any Magpie model and return its reply + route/usage. |
| `magpie_swarm_create` | Initialize a new Magpie swarm session and shared board. |
| `magpie_swarm_add` | Spawn one worker or a parallel group (`n` / `tasks`) on chosen Magpie models. |
| `magpie_swarm_status` | Inspect member states (`working`/`waiting`/`error`/`killed`), usage, and routes. |
| `magpie_swarm_post` | Post a message to the board and wake `@mentioned` workers. |
| `magpie_swarm_board` | Read board posts after sequence number `since`. |
| `magpie_swarm_wait` | Event-driven wait for `any_post`, `mention_coordinator`, or `idle`. |
| `magpie_swarm_model` | Hot-swap a worker's Magpie model while preserving history and resuming errors. |
| `magpie_swarm_kill` | Abort a worker (or group) and optionally remove its git worktree. |
| `magpie_presets` | Read or update default & per-role model presets shared with the Sidebar UI. |

## Environment Configuration (Optional)

- `MAGPIE_BASE_URL`: Override gateway base URL (defaults to `~/.config/magpie/gateway.json` `url`, then `http://127.0.0.1:3425`).
- `MAGPIE_API_KEY`: Optional Bearer token if gateway auth is enforced.
- `MAGPIE_SWARM_STATE_DIR`: Override state directory (defaults to `~/.gemini/antigravity/plugin_data/magpie-swarm`).

## Verification

Run the automated test suite (uses a local mock HTTP server, zero external dependencies):

```sh
node --test tests/magpie-swarm.test.mjs
```
