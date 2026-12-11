---
name: magpie-swarm
description: Orchestrate one-shot subagents and parallel multi-model swarm workers backed by the local Magpie gateway (`http://127.0.0.1:3425`). Use when the user asks to assign specific Magpie gateway models to subagents or swarm workers, run multi-model reviews/experiments, or bypass Antigravity's built-in model restriction for delegated workers.
---

# Magpie Swarm Playbook

Use this workflow whenever subagents or swarm workers need to run on models served by the local Magpie gateway instead of Antigravity's built-in models.

## 1. Discover available models and quotas

Always check live models and cached quotas before spawning workers:

```text
magpie_models{include_quotas: true, kept_quotas: true}
```

- Filter with `provider` (e.g. `"auto"`, `"qwen"`, `"codex"`) when looking for a specific vendor.
- Prefer routing groups (`auto/...` or `group/...`) when automatic fallback is desirable, or explicit `provider/model` IDs when the user requests a specific vendor/model.
- Avoid providers whose quota window has `remaining: 0` before `resetsAt` or reports an `error`.

## 2. Choose one-shot subagent vs. parallel swarm

- **Single focused task** (one question, one review, one file inspection): call `magpie_subagent_run` directly.
- **Multiple independent pieces or cross-model comparison/verification**: create a swarm with `magpie_swarm_create`, launch workers in parallel with `magpie_swarm_add`, and coordinate via `magpie_swarm_wait`, `magpie_swarm_board`, and `magpie_swarm_post`.

## 3. Choose `mode` and `workspace` safely

- **`mode: "readonly"`** (default): Use for analysts, reviewers, verifiers, and researchers. Exposes only `read_file`, `list_dir`, `search_text`, `post_board`, and `read_board`.
- **`mode: "readwrite"` + `workspace: "worktree"`**: Use whenever multiple workers edit code or run tests in parallel. Each worker gets an isolated `git worktree` branch so edits never collide.
- Keep `workspace: "inherit"` only for `readonly` workers or a single writer.

## 4. Coordinate and handle quota exhaustion

1. Launch all independent workers with `magpie_swarm_add` (they run asynchronously in the background; `add` returns immediately).
2. Wait for progress with `magpie_swarm_wait{swarm_id, since, wait_for: "idle"}` (or `"any_post"` / `"mention_coordinator"`).
3. Inspect results with `magpie_swarm_board` and `magpie_swarm_status`.
4. If a worker enters `state: "error"` with `is_quota_error: true`, inspect `magpie_models` for another model with remaining allowance and call:
   ```text
   magpie_swarm_model{swarm_id, name, model: "<replacement-model>", resume: true}
   ```
   This preserves the worker's conversation history and resumes it on the new model.
5. Clean up finished workers (and temporary worktrees if already merged/discarded) with `magpie_swarm_kill`.

## 5. Sidebar UI & Role Presets

The plugin includes an Antigravity Auxiliary Pane sidecar (`[Magpie Swarm](sidecar://magpie-swarm/magpie_board/)`) where the user can visually pick Magpie models via provider-grouped dropdowns, save role presets (`architect`, `coder`, `reviewer`, `researcher`, etc.) to `presets.json`, launch/hot-swap swarm workers, and watch the live board.

- `magpie_models` returns both live models/quotas and the user's current `presets`, plus Antigravity built-in Gemini models (`antigravity/inherit`, `antigravity/pro`, `antigravity/flash`, `antigravity/flash_lite`).
- `magpie_presets` reads or updates `presets.json` from chat.
- When `model` is omitted in `magpie_subagent_run` or `magpie_swarm_add`, the runtime automatically resolves the matching role preset (by `role` or worker `name`) and falls back to `default_model`.
- Hybrid routing: if a role resolves to `antigravity/*`, delegate it to Antigravity's built-in `invoke_subagent` (`Model`: `"inherit"|"pro"|"flash"|"flash_lite"`) or native `/swarm`; if it resolves to a Magpie gateway model ID, run it via `magpie_subagent_run` / `magpie_swarm_add`.

## 6. Using Magpie workers inside native `/swarm`

When running inside a native Antigravity `/swarm` where the user asks for Magpie-hosted models on specific roles, the coordinator (or a native worker) can call `magpie_subagent_run` or `magpie_swarm_*` directly as an MCP bridge to delegate those subtasks to Magpie gateway models and post the verified results back to the native swarm board.
