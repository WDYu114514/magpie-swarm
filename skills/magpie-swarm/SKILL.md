---
name: magpie-swarm
description: Orchestrate one-shot subagents and native-parity parallel multi-model swarms (title, channels, narrator, monitor, inherit/share/branch workspaces, helpers, and model hot-swap) backed by the local Magpie gateway (`http://127.0.0.1:3425`) and Antigravity native Gemini (`antigravity/*`).
---

# Magpie Swarm Playbook (Native Swarm Parity + Free Model Selection)

**Trigger rule**: Whenever the user invokes `/magpie-swarm <task>` (or `/magpie-swarm` alone), **unconditionally start a swarm session** via `magpie_swarm_create` (passing `conversation_id`) and `magpie_swarm_add` to execute `<task>`, unless the user explicitly asks to inspect, debug, or modify the `magpie-swarm` plugin source code itself.

Except for **model selection** (where any Magpie gateway model or `antigravity/*` native Gemini tier may be chosen per role), follow Antigravity's native `/swarm` workflow:

## 1. Check available models and quotas

```text
magpie_models{include_quotas: true, kept_quotas: true}
```

- Returns `antigravity/*` built-in Gemini models, live Magpie gateway models, cached quotas, and saved `presets`.
- Prefer routing groups (`auto/*`, `group/*`) when automatic fallback is desired, or explicit `provider/model` IDs requested by the user.

## 2. Start a native-parity swarm

1. **Create & name the swarm**: `magpie_swarm_create{title, cwd, conversation_id}` (always pass your current `conversation_id` so the sidebar UI stays scoped to the active conversation; rename later with `magpie_swarm_title`).
2. **Add task workers** with `magpie_swarm_add`:
   - Give parallel authors isolated workspaces: `workspace: "share"` (git worktree) or `workspace: "branch"` (isolated git clone). Keep readers/verifiers on `workspace: "inherit"`.
   - Split big work into channels with `magpie_swarm_channel{op: "create", channel, topic}` and `channels: ["<channel>"]` on `add`.
   - Leave `model` unset to inherit `presets.json` (`default_model` or role preset), or pass any Magpie / `antigravity/*` model ID.
   - If a role resolves to `antigravity/*`, delegate it via Antigravity's built-in `invoke_subagent` (`Model`: `"inherit"|"pro"|"flash"|"flash_lite"`) or native `/swarm`.
3. **Add `narrator` & `monitor`** (when orchestrating multi-worker runs):
   - `magpie_swarm_add{swarm_id, name: "narrator", role: "narrator", brief: "Keep view.json current from board posts."}` — wakes on every board post, maintains `view.json`, never posts to the board, and processes `@narrator user feedback:`.
   - `magpie_swarm_add{swarm_id, name: "monitor", role: "monitor", brief: "Watch for stalls."}` — runs deterministic stall ticks (`[stall]` alerts citing `#seq`), goes dormant on `[done] ...`, and resumes on `@monitor resume`.

## 3. Coordinate via board, channels & wait

- Use `@name`, `@all`, and `@#<channel>` to address specific workers or channels (`@#main` is disallowed; use `@all`).
- Workers may spawn scoped sub-workers using `add_helper` / `kill_helper` (they can only kill helpers they added).
- Killed member names are permanently reserved (`kill` cannot be undone; add `<name>-2` for a replacement).
- Wait with `magpie_swarm_wait{swarm_id, since, wait_for: "idle" | "mention_coordinator" | "any_post"}` instead of busy polling.
- When finished, post `[done] <summary>` on `main` so `monitor` goes dormant.

## 4. Quota fallback & Sidebar UI

- If a Magpie worker enters `state: "error"` with `is_quota_error: true`, switch it with `magpie_swarm_model{swarm_id, name, model: "<replacement>", resume: true}` (keeps conversation history).
- The 6-tab **Magpie Swarm** sidecar (`[Magpie Swarm](sidecar://magpie-swarm/magpie_board/)`) mirrors Antigravity's native `swarm_board` (`总览`、`消息板`、`成员`、`图谱`、`选模`、`原始`).
