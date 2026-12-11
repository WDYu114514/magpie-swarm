# Magpie Swarm (`magpie-swarm`)

**English** | [简体中文](./README.zh-CN.md)

An Antigravity plugin on branch `native-swarm-parity` that replicates Antigravity's native `/swarm` orchestration and `swarm_board` UI — **while unlocking free model selection** across local [Magpie](https://usemagpie.ai) gateway models (`auto/*`, `codex/*`, `qwen/*`, `deepseek/*`, etc.) and Antigravity built-in Gemini (`antigravity/*`).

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
- **`mcp_config.json`**: Registers the zero-dependency stdio MCP server (`node`).
- **`server/index.mjs`**: Exposes **13 MCP tools** over stdio JSON-RPC 2.0 (`server/protocol.mjs`).
- **`server/channels.mjs`**: Native `@name` / `@all` / `@#channel` mention routing and per-member channel visibility (`main`, `*`, control messages).
- **`server/native-models.mjs`**: Antigravity built-in Gemini catalog (`antigravity/inherit`, `antigravity/pro`, `antigravity/flash`, `antigravity/flash_lite`).
- **`server/presets.mjs`**: Shared `presets.json` store for default and per-role models (`worker`, `verifier`, `narrator`, `monitor`).
- **`server/worker-tools.mjs`**: Workspace-sandboxed tools (`read_file`, `list_dir`, `search_text`, `post_board`, `read_board`, `write_file`, `edit_file`, `run_command`, `add_helper`, `kill_helper`, plus narrator-only `write_overview`/`read_overview`).
- **`server/swarm-manager.mjs`**: Native-parity swarm runtime with `coordinator`, `narrator` (`view.json`), deterministic `monitor` stall-detection, channels, `inherit`/`share`/`branch` workspaces, permanent `kill`, and hot model switching.
- **`sidecars/magpie_board/`**: 6-tab Antigravity Sidebar UI matching native `swarm_board` (**Overview**, **Board**, **Members**, **Graph**, **Models**, **Raw**).

## MCP Tools (13)

| Tool | Purpose |
|---|---|
| `magpie_models` | List `antigravity/*` native Gemini + Magpie gateway models, quotas, and `presets`. |
| `magpie_presets` | Read or update default & per-role model presets shared with the Sidebar UI. |
| `magpie_subagent_run` | Run a one-shot subagent on any Magpie model (or return native route for `antigravity/*`). |
| `magpie_swarm_create` | Initialize a new swarm session with coordinator, channel registry, and board. |
| `magpie_swarm_title` | Set or rename a swarm's title. |
| `magpie_swarm_channel` | `create`, `subscribe`, `unsubscribe`, `list`, or `archive` channels. |
| `magpie_swarm_add` | Spawn `worker`, `narrator`, `monitor`, or sharded `tasks`/`n` groups with `inherit`/`share`/`branch` workspaces. |
| `magpie_swarm_status` | Inspect ordered members, channels, unread counts, usage, and routes. |
| `magpie_swarm_post` | Post to `main` or a channel and wake `@mentioned` / `@#channel` members and `narrator`. |
| `magpie_swarm_board` | Read board posts with optional `channel` filter and `status: true` table. |
| `magpie_swarm_wait` | Event-driven wait for `any_post` (`mentions_only`), `mention_coordinator`, or `idle`. |
| `magpie_swarm_model` | Hot-swap a worker's Magpie model while preserving conversation history. |
| `magpie_swarm_kill` | Permanently kill a member/group (refusing name reuse) and clean up `share`/`branch` copies. |

## Verification

Run the automated test suite (zero external dependencies):

```sh
npm test
```
