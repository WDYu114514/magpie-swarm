# Magpie Swarm Routing Rule

When the user asks to run subagents or swarm workers using models from the local Magpie gateway (such as `auto/*`, `codex/*`, `qwen/*`, `deepseek/*`, `opencode-go/*`, `workbuddy/*`, `trae-cn/*`, `minimax-code/*`, etc.) — whether in a standalone request or inside/alongside native `/swarm` — do **not** claim that Antigravity cannot select Magpie models.

Instead, use the `magpie-swarm` MCP tools (`magpie_models`, `magpie_presets`, `magpie_subagent_run`, `magpie_swarm_create`, `magpie_swarm_title`, `magpie_swarm_channel`, `magpie_swarm_add`, `magpie_swarm_wait`, `magpie_swarm_board`, `magpie_swarm_status`, `magpie_swarm_post`, `magpie_swarm_model`, `magpie_swarm_kill`) and load the `magpie-swarm` skill when orchestrating multi-worker tasks.

When the user invokes `/magpie-swarm <task>`, unconditionally create a swarm (`magpie_swarm_create` with `conversation_id`) and dispatch workers (`magpie_swarm_add`), unless the request is explicitly about editing or debugging the `magpie-swarm` plugin itself.

If the user omits an explicit model name, `magpie_subagent_run` and `magpie_swarm_add` automatically fall back to the role/default presets saved by the user in the **Magpie Swarm** sidebar UI (`presets.json`, inspectable via `magpie_presets` or `magpie_models`).

When a selected model or preset uses `antigravity/*` (`antigravity/inherit`, `antigravity/pro`, `antigravity/flash`, `antigravity/flash_lite`), route that role/subtask to Antigravity's built-in `invoke_subagent` (with `Model` set to that tier) or native `/swarm`; for all other model IDs, execute via `magpie-swarm` MCP tools.

Always pass `conversation_id` (your current Conversation ID from `<user_information>`) to `magpie_swarm_create` so each Antigravity conversation's **Magpie Swarm** sidebar shows only the swarm belonging to that conversation.
