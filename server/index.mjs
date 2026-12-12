import { MagpieClient } from './magpie-client.mjs';
import { NATIVE_MODELS } from './native-models.mjs';
import { McpStdioServer } from './protocol.mjs';
import { SwarmManager } from './swarm-manager.mjs';

const client = new MagpieClient();
const manager = new SwarmManager({ client });

const server = new McpStdioServer({
  name: 'magpie-swarm',
  version: '1.0.0',
  instructions:
    'Use magpie_models to inspect local Magpie gateway models and quotas, magpie_subagent_run for one-shot Magpie subagents, and magpie_swarm_* tools to orchestrate parallel Magpie swarm workers.',
});

server.registerTool(
  {
    name: 'magpie_models',
    description:
      'List available models (and optionally remaining provider quotas) from the local Magpie gateway.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          description: 'Optional model kind filter passed to /v1/models (e.g. "all", "image"). Omit for chat models.',
        },
        provider: {
          type: 'string',
          description: 'Optional provider prefix or owned_by filter (e.g. "auto", "qwen", "codex", "deepseek").',
        },
        include_quotas: {
          type: 'boolean',
          description: 'Include provider quota summary from /v1/magpie/quotas (default true).',
        },
        kept_quotas: {
          type: 'boolean',
          description: 'Pass ?kept=1 to /v1/magpie/quotas for instant cached readings (default true).',
        },
        include_native: {
          type: 'boolean',
          description: 'Include Antigravity built-in Gemini models (`antigravity/*`, default true).',
        },
      },
    },
  },
  async (args) => {
    const includeQuotas = args.include_quotas !== false;
    const keptQuotas = args.kept_quotas !== false;
    const includeNative = args.include_native !== false;
    const providerFilter = args.provider ? String(args.provider).trim().toLowerCase() : '';

    const [helloRes, modelsRes, quotasRes] = await Promise.all([
      client.getHello().catch((err) => ({ error: err.message })),
      client.listModels({ kind: args.kind }).catch((err) => ({ error: err.message, data: [] })),
      includeQuotas
        ? client.getQuotas({ kept: keptQuotas }).catch((err) => ({ error: err.message }))
        : Promise.resolve(null),
    ]);

    let models = Array.isArray(modelsRes?.data) ? modelsRes.data : [];
    if (includeNative) {
      models = [...NATIVE_MODELS, ...models];
    }
    if (providerFilter) {
      models = models.filter(
        (m) =>
          String(m.id || '').toLowerCase().startsWith(`${providerFilter}/`) ||
          String(m.owned_by || '').toLowerCase() === providerFilter,
      );
    }

    const result = {
      gateway: client.baseUrl,
      hello: helloRes,
      count: models.length,
      presets: manager.getPresets(),
      models: models.map((m) => ({
        id: m.id,
        owned_by: m.owned_by,
        display_name: m.display_name,
        native: Boolean(m.native),
        native_tier: m.native_tier || undefined,
        reasoning: m.reasoning,
        reasoning_levels: m.reasoning_levels,
        context_window: m.context_window,
        max_output_tokens: m.max_output_tokens,
      })),
    };

    if (includeQuotas) {
      if (quotasRes?.error) {
        result.quotas_error = quotasRes.error;
      } else {
        const quotas = Array.isArray(quotasRes?.data) ? quotasRes.data : [];
        result.quotas = providerFilter
          ? quotas.filter((q) => String(q.provider || '').toLowerCase() === providerFilter)
          : quotas;
      }
    }

    return result;
  },
);

server.registerTool(
  {
    name: 'magpie_subagent_run',
    description:
      'Run a single standalone subagent on any local Magpie gateway model (or the saved Sidebar default_model) with workspace tools and return its final response.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Exact Magpie model ID (optional if default_model is saved in presets).' },
        prompt: { type: 'string', description: 'Task prompt for the subagent.' },
        cwd: { type: 'string', description: 'Workspace directory path (defaults to current working directory).' },
        mode: {
          type: 'string',
          enum: ['readonly', 'readwrite'],
          description: 'Tool permission mode: "readonly" (default) or "readwrite".',
        },
        reasoning_effort: { type: 'string', description: 'Optional reasoning effort (e.g. "low", "high", "xhigh").' },
        max_steps: { type: 'integer', description: 'Maximum model/tool loop iterations (default 20, max 60).' },
        system_prompt: { type: 'string', description: 'Optional custom system prompt.' },
      },
      required: ['prompt'],
    },
  },
  async (args) => manager.runOneShot(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_create',
    description:
      'Create and initialize a new Magpie-backed parallel swarm session with a shared message board. Pass `conversation_id` so each Antigravity conversation pane only displays its own swarm.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Optional custom swarm ID ([a-zA-Z0-9_-]{1,64}). Auto-generated if omitted.' },
        title: { type: 'string', description: 'Human-readable swarm title.' },
        cwd: { type: 'string', description: 'Base workspace directory path (defaults to current working directory).' },
        conversation_id: {
          type: 'string',
          description: 'Antigravity Conversation ID to bind this swarm to the current conversation sidebar.',
        },
      },
    },
  },
  async (args) => manager.createSwarm(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_add',
    description:
      'Add one or more workers (or `narrator` / `monitor` / sharded `tasks` / `n`) running on specific Magpie/Gemini models (or saved presets) and launch them in parallel.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID created by magpie_swarm_create (defaults to "default").' },
        name: { type: 'string', description: 'Lowercase worker name (or base name when `n` or `tasks` is set).' },
        model: { type: 'string', description: 'Magpie or antigravity/* model ID (optional if role/default preset is saved).' },
        brief: { type: 'string', description: 'Public assignment posted on the board for this worker.' },
        role: { type: 'string', description: 'Member role: "worker" (default), "narrator", "monitor", or custom role.' },
        mode: {
          type: 'string',
          enum: ['readonly', 'readwrite'],
          description: 'Tool permission mode (defaults to "readwrite" for workers, "readonly" for narrator/monitor).',
        },
        workspace: {
          type: 'string',
          enum: ['inherit', 'share', 'branch', 'worktree'],
          description: '"inherit" shares `cwd`; "share" (or "worktree") creates a git worktree; "branch" creates an isolated git clone.',
        },
        channels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional channel names to subscribe this worker to.',
        },
        cwd: { type: 'string', description: 'Optional workspace directory override.' },
        reasoning_effort: { type: 'string', description: 'Optional reasoning effort supported by the selected model.' },
        max_steps: { type: 'integer', description: 'Maximum steps per turn (default 20, max 60).' },
        fork: { type: 'string', description: 'Optional existing worker name whose conversation history to fork.' },
        tasks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional slice targets spawning `<name>-1..k` in parallel.',
        },
        n: { type: 'integer', description: 'Optional homogeneous copy count spawning `<name>-1..n`.' },
        avatar: {
          type: 'string',
          enum: ['noted', 'spill', 'no-thoughts', 'nope', 'processing', 'im-fine', 'obsessed', 'love', 'small-win', 'same', 'dizzy', 'sleepy'],
          description:
            'Optional bee sticker avatar for the sidebar UI. Omit to auto-assign by function: coordinator=noted, narrator=spill, monitor=no-thoughts, verifier/review/test=nope, research=processing, debug/fix=im-fine, writer/editor/docs=obsessed, design/ui=love, build/setup/integrate=small-win, helper=same.',
        },
      },
      required: ['name', 'brief'],
    },
  },
  async (args) => manager.addWorker(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_title',
    description: 'Set or rename the title of a swarm.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        title: { type: 'string', description: 'New swarm title.' },
      },
      required: ['swarm_id', 'title'],
    },
  },
  async (args) => manager.setTitle(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_channel',
    description: 'Create, subscribe, unsubscribe, list, or archive swarm channels.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        op: {
          type: 'string',
          enum: ['create', 'subscribe', 'unsubscribe', 'list', 'archive'],
          description: 'Channel operation.',
        },
        channel: { type: 'string', description: 'Channel name (lowercase [a-z][a-z0-9-]{0,23}, not main/all/here).' },
        topic: { type: 'string', description: 'Optional channel topic (for create).' },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: 'Member names (for subscribe/unsubscribe).',
        },
      },
      required: ['swarm_id', 'op'],
    },
  },
  async (args) => manager.manageChannel(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_status',
    description: 'Inspect swarm state, active/waiting/error/killed workers, token usage, and Magpie routing info.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
      },
      required: ['swarm_id'],
    },
  },
  async (args) => manager.getStatus(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_post',
    description: 'Post a message onto the swarm board (optionally in a channel) and wake any @mentioned waiting workers.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        text: { type: 'string', description: 'Message text (use @<worker>, @all, or @#<channel> to wake members).' },
        from: { type: 'string', description: 'Sender name (default "coordinator").' },
        channel: { type: 'string', description: 'Target channel (defaults to "main").' },
      },
      required: ['swarm_id', 'text'],
    },
  },
  async (args) => manager.postMessage(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_board',
    description: 'Read messages from the swarm board after sequence number `since` (with optional channel filter and status table).',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        since: { type: 'integer', description: 'Return posts with seq > since (default 0).' },
        limit: { type: 'integer', description: 'Max posts to return (default 100, max 500).' },
        channel: { type: 'string', description: 'Optional channel filter ("*" for all, "main", or channel name).' },
        status: { type: 'boolean', description: 'Include live member status table when true.' },
      },
      required: ['swarm_id'],
    },
  },
  async (args) => manager.readBoard(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_wait',
    description: 'Event-driven wait for new board posts, coordinator mentions, or all workers becoming idle.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        since: { type: 'integer', description: 'Ignore posts with seq <= since (default 0).' },
        wait_for: {
          type: 'string',
          enum: ['any_post', 'mention_coordinator', 'idle'],
          description: 'Condition to wait for (default "any_post").',
        },
        mentions_only: {
          type: 'boolean',
          description: 'When true with wait_for="any_post", wake only on @coordinator or @all.',
        },
        timeout_seconds: { type: 'number', description: 'Timeout in seconds (default 60, max 300).' },
      },
      required: ['swarm_id'],
    },
  },
  async (args) => manager.waitForActivity(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_model',
    description: 'Switch a waiting or errored worker to another Magpie gateway model while preserving its conversation history.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        name: { type: 'string', description: 'Worker name.' },
        model: { type: 'string', description: 'New Magpie gateway model ID.' },
        reasoning_effort: { type: 'string', description: 'Optional updated reasoning effort.' },
        resume: { type: 'boolean', description: 'Automatically resume an errored or pending worker (default true).' },
      },
      required: ['swarm_id', 'name', 'model'],
    },
  },
  async (args) => manager.setModel(args),
);

server.registerTool(
  {
    name: 'magpie_swarm_kill',
    description: 'Terminate a worker (or `<name>-1..k` group) and optionally remove its git worktree.',
    inputSchema: {
      type: 'object',
      properties: {
        swarm_id: { type: 'string', description: 'Swarm ID.' },
        name: { type: 'string', description: 'Worker name or group prefix.' },
        cleanup_worktree: { type: 'boolean', description: 'Remove created git worktree directory if true (default false).' },
      },
      required: ['swarm_id', 'name'],
    },
  },
  async (args) => manager.killWorker(args),
);

server.registerTool(
  {
    name: 'magpie_presets',
    description: 'Read or update saved default and per-role Magpie model presets shared with the Magpie Swarm sidebar UI.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['get', 'set'],
          description: '"get" returns current presets (default); "set" saves updated presets.',
        },
        default_model: { type: 'string', description: 'Default Magpie model ID when no role preset or explicit model is given.' },
        default_reasoning_effort: { type: 'string', description: 'Default reasoning effort.' },
        roles: {
          type: 'object',
          description: 'Role preset map: { [roleName]: { model, reasoning_effort, mode, workspace } }.',
        },
      },
    },
  },
  async (args) => {
    const action = args.action === 'set' ? 'set' : 'get';
    if (action === 'get') {
      return { presets: manager.getPresets() };
    }
    const current = manager.getPresets();
    const merged = {
      default_model: args.default_model !== undefined ? args.default_model : current.default_model,
      default_reasoning_effort:
        args.default_reasoning_effort !== undefined
          ? args.default_reasoning_effort
          : current.default_reasoning_effort,
      roles: args.roles !== undefined ? args.roles : current.roles,
    };
    return { presets: manager.savePresets(merged) };
  },
);

const onSignal = () => {
  manager.shutdown();
  process.exit(0);
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

server.start();
