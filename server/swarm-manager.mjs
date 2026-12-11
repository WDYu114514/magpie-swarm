import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNativeModel, parseNativeModelTier } from './native-models.mjs';
import { readPresets, resolvePresetForRole, writePresets } from './presets.mjs';
import { createWorkerToolkit } from './worker-tools.mjs';

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const SWARM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_MAX_STEPS = 20;
const DEFAULT_MAX_BOARD_POSTS = 200;

export function defaultStateDir() {
  if (process.env.MAGPIE_SWARM_STATE_DIR && process.env.MAGPIE_SWARM_STATE_DIR.trim()) {
    return path.resolve(process.env.MAGPIE_SWARM_STATE_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'magpie-swarm');
}

function nowIso() {
  return new Date().toISOString();
}

function extractMentions(text) {
  const mentions = new Set();
  const re = /(?:^|[\s(\["'`])@([a-z0-9_-]+)/gi;
  let match;
  while ((match = re.exec(String(text || ''))) !== null) {
    mentions.add(match[1].toLowerCase());
  }
  return Array.from(mentions);
}

function formatBoardPostsForPrompt(posts) {
  return posts.map((p) => `[#${p.seq} @${p.agent} ${p.time}]\n${p.text}`).join('\n\n---\n\n');
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') return rawArgs;
  try {
    return JSON.parse(rawArgs);
  } catch (err) {
    throw new Error(`Invalid JSON tool arguments: ${err.message}`);
  }
}

/**
 * Manages Magpie-backed one-shot subagents and multi-worker parallel swarms.
 */
export class SwarmManager extends EventEmitter {
  /**
   * @param {{ client: import('./magpie-client.mjs').MagpieClient, stateDir?: string, nativeLauncher?: Function }} options
   */
  constructor({ client, stateDir, nativeLauncher } = {}) {
    super();
    this.setMaxListeners(100);
    this.client = client;
    this.stateDir = stateDir ? path.resolve(stateDir) : defaultStateDir();
    this.nativeLauncher = typeof nativeLauncher === 'function' ? nativeLauncher : null;
    this.swarms = new Map();
    this.activeControllers = new Map(); // `${swarmId}:${workerName}` -> AbortController
    this.runningTurns = new Map(); // `${swarmId}:${workerName}` -> Promise
  }

  _swarmDir(swarmId) {
    if (!SWARM_ID_RE.test(String(swarmId || ''))) {
      throw new Error(`Invalid swarm_id: ${swarmId}`);
    }
    return path.join(this.stateDir, swarmId);
  }

  _membersFile(swarmId) {
    return path.join(this._swarmDir(swarmId), 'members.json');
  }

  _boardFile(swarmId) {
    return path.join(this._swarmDir(swarmId), 'board.jsonl');
  }

  _workerMessagesFile(swarmId, workerName) {
    return path.join(this._swarmDir(swarmId), 'workers', `${workerName}.json`);
  }

  _hasActiveTurnsForSwarm(swarmId) {
    const prefix = `${swarmId}:`;
    for (const key of this.runningTurns.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  _statMtime(filePath) {
    try {
      return fs.statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
  }

  _readBoardFromDisk(boardPath) {
    const board = [];
    if (fs.existsSync(boardPath)) {
      const lines = fs.readFileSync(boardPath, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        board.push(JSON.parse(line));
      }
    }
    return board;
  }

  _loadSwarm(swarmId) {
    const membersPath = this._membersFile(swarmId);
    const boardPath = this._boardFile(swarmId);

    if (this.swarms.has(swarmId)) {
      const cached = this.swarms.get(swarmId);
      if (!this._hasActiveTurnsForSwarm(swarmId)) {
        const membersMtimeMs = this._statMtime(membersPath);
        const boardMtimeMs = this._statMtime(boardPath);
        if (membersMtimeMs && membersMtimeMs !== cached.membersMtimeMs) {
          const meta = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
          cached.title = meta.title || cached.title;
          cached.cwd = meta.cwd || cached.cwd;
          cached.created_at = meta.created_at || cached.created_at;
          cached.max_board_posts = meta.max_board_posts || DEFAULT_MAX_BOARD_POSTS;
          cached.members = meta.members || {};
          cached.membersMtimeMs = membersMtimeMs;
        }
        if (boardMtimeMs && boardMtimeMs !== cached.boardMtimeMs) {
          cached.board = this._readBoardFromDisk(boardPath);
          cached.boardMtimeMs = boardMtimeMs;
        }
      }
      return cached;
    }

    if (!fs.existsSync(membersPath)) {
      throw new Error(`Swarm not found: ${swarmId}`);
    }
    const meta = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
    const board = this._readBoardFromDisk(boardPath);
    const swarm = {
      id: meta.id || swarmId,
      title: meta.title || swarmId,
      cwd: meta.cwd,
      created_at: meta.created_at,
      max_board_posts: meta.max_board_posts || DEFAULT_MAX_BOARD_POSTS,
      members: meta.members || {},
      board,
      membersMtimeMs: this._statMtime(membersPath),
      boardMtimeMs: this._statMtime(boardPath),
    };
    this.swarms.set(swarmId, swarm);
    return swarm;
  }

  _saveMembers(swarm) {
    const dir = this._swarmDir(swarm.id);
    fs.mkdirSync(path.join(dir, 'workers'), { recursive: true });
    const payload = {
      id: swarm.id,
      title: swarm.title,
      cwd: swarm.cwd,
      created_at: swarm.created_at,
      max_board_posts: swarm.max_board_posts,
      members: swarm.members,
    };
    const file = this._membersFile(swarm.id);
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), 'utf8');
    swarm.membersMtimeMs = this._statMtime(file);
  }

  /**
   * Read saved default & role presets.
   */
  getPresets() {
    return readPresets(this.stateDir);
  }

  /**
   * Save default & role presets.
   */
  savePresets(nextPresets) {
    return writePresets(this.stateDir, nextPresets);
  }

  /**
   * List all persisted swarms under `stateDir`, sorted newest-first.
   */
  listSwarms() {
    if (!fs.existsSync(this.stateDir)) return [];
    const entries = fs.readdirSync(this.stateDir, { withFileTypes: true });
    const summaries = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SWARM_ID_RE.test(entry.name)) continue;
      const membersPath = path.join(this.stateDir, entry.name, 'members.json');
      if (!fs.existsSync(membersPath)) continue;
      try {
        const swarm = this._loadSwarm(entry.name);
        const memberList = Object.values(swarm.members || {});
        const workingCount = memberList.filter((m) => m.state === 'working').length;
        const latestMemberAt = memberList.reduce(
          (acc, m) => (m.updated_at && m.updated_at > acc ? m.updated_at : acc),
          '',
        );
        const latestBoardAt = swarm.board.length > 0 ? swarm.board[swarm.board.length - 1].time : '';
        const updatedAt = [swarm.created_at || '', latestMemberAt, latestBoardAt].sort().pop() || '';
        summaries.push({
          swarm_id: swarm.id,
          title: swarm.title,
          cwd: swarm.cwd,
          created_at: swarm.created_at,
          updated_at: updatedAt,
          head: swarm.board.length,
          member_count: memberList.length,
          working_count: workingCount,
        });
      } catch {
        // Ignore malformed directories
      }
    }
    summaries.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return summaries;
  }

  _loadWorkerMessages(swarmId, workerName) {
    const file = this._workerMessagesFile(swarmId, workerName);
    if (!fs.existsSync(file)) return [];
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(data.messages) ? data.messages : [];
  }

  _saveWorkerMessages(swarmId, workerName, messages) {
    const file = this._workerMessagesFile(swarmId, workerName);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ messages }, null, 2), 'utf8');
  }

  async _validateModel(model) {
    const modelId = String(model || '').trim();
    if (!modelId) {
      throw new Error('model is required');
    }
    const res = await this.client.listModels();
    const list = Array.isArray(res?.data) ? res.data : [];
    const match = list.find((m) => m.id === modelId);
    if (!match) {
      const sample = list.slice(0, 12).map((m) => m.id).join(', ');
      throw new Error(
        `Model "${modelId}" is not available on Magpie gateway (${this.client.baseUrl}). Available examples: ${sample || 'none'}`,
      );
    }
    return match;
  }

  /**
   * Create and initialize a new swarm.
   */
  createSwarm({ swarm_id, title, cwd } = {}) {
    const id = swarm_id ? String(swarm_id).trim() : `swarm-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    if (!SWARM_ID_RE.test(id)) {
      throw new Error(`Invalid swarm_id "${id}": use 1-64 characters of [a-zA-Z0-9_-]`);
    }
    const dir = this._swarmDir(id);
    if (fs.existsSync(this._membersFile(id))) {
      throw new Error(`Swarm already exists: ${id}`);
    }
    const resolvedCwd = path.resolve(cwd || process.cwd());
    if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${resolvedCwd}`);
    }

    fs.mkdirSync(path.join(dir, 'workers'), { recursive: true });
    fs.writeFileSync(this._boardFile(id), '', 'utf8');

    const swarm = {
      id,
      title: String(title || id),
      cwd: resolvedCwd,
      created_at: nowIso(),
      max_board_posts: DEFAULT_MAX_BOARD_POSTS,
      members: {},
      board: [],
      membersMtimeMs: 0,
      boardMtimeMs: this._statMtime(this._boardFile(id)),
    };
    this.swarms.set(id, swarm);
    this._saveMembers(swarm);
    return {
      swarm_id: swarm.id,
      title: swarm.title,
      cwd: swarm.cwd,
      state_dir: dir,
      created_at: swarm.created_at,
    };
  }

  _appendBoardPost(swarm, agent, text) {
    const seq = swarm.board.length + 1;
    const entry = {
      seq,
      agent,
      text: String(text || ''),
      time: nowIso(),
    };
    swarm.board.push(entry);
    const boardFile = this._boardFile(swarm.id);
    fs.appendFileSync(boardFile, JSON.stringify(entry) + '\n', 'utf8');
    swarm.boardMtimeMs = this._statMtime(boardFile);
    this.emit(`swarm:${swarm.id}`, { type: 'post', post: entry });
    return entry;
  }

  _routeMentions(swarm, post) {
    if (swarm.board.length >= swarm.max_board_posts) return [];
    const mentions = extractMentions(post.text);
    if (mentions.length === 0) return [];

    const hasAll = mentions.includes('all');
    const woken = [];
    for (const member of Object.values(swarm.members)) {
      if (member.state === 'killed') continue;
      if (member.name === post.agent) continue;

      const targeted =
        hasAll ||
        mentions.includes(member.name.toLowerCase()) ||
        (member.group_prefix && mentions.includes(member.group_prefix.toLowerCase()));

      if (!targeted) continue;

      if (member.state === 'waiting') {
        woken.push(member.name);
        this._wakeWorkerWithUnread(swarm, member);
      } else if (member.state === 'working') {
        member.pending_wake = true;
        this._saveMembers(swarm);
      }
    }
    return woken;
  }

  _buildWorkerSystemPrompt(swarm, member) {
    return [
      `You are swarm worker "${member.name}" (role: ${member.role}) in swarm "${swarm.title}" (${swarm.id}).`,
      `Your workspace directory is: ${member.workspace_path}`,
      `Tool mode: ${member.mode}.`,
      member.mode === 'readonly'
        ? 'You may inspect files using read_file, list_dir, and search_text. You cannot write files or run shell commands.'
        : 'You may read, write, edit files, and run commands inside your workspace directory.',
      'You collaborate with the coordinator and peer workers via the shared board (post_board, read_board).',
      'When you finish your assigned task, respond clearly with your findings/results (or call post_board mentioning @coordinator). If you finish without calling post_board, your final reply is automatically posted to @coordinator.',
    ].join('\n');
  }

  _scheduleWorkerTurn(swarm, member, messages) {
    const key = `${swarm.id}:${member.name}`;
    if (this.runningTurns.has(key)) {
      member.pending_wake = true;
      this._saveMembers(swarm);
      return;
    }

    member.state = 'working';
    member.last_error = null;
    member.is_quota_error = false;
    member.updated_at = nowIso();
    this._saveMembers(swarm);
    this.emit(`swarm:${swarm.id}`, { type: 'worker_state', name: member.name, state: 'working' });

    const promise = this._runWorkerTurn(swarm, member, messages)
      .catch((err) => {
        process.stderr.write(`[magpie-swarm] unexpected worker loop error (${key}): ${err?.stack || err}\n`);
      })
      .finally(() => {
        this.runningTurns.delete(key);
        this.activeControllers.delete(key);
      });

    this.runningTurns.set(key, promise);
  }

  _wakeWorkerWithUnread(swarm, member) {
    const unread = swarm.board.filter((p) => p.seq > (member.last_read_seq || 0));
    if (unread.length === 0) return;

    const messages = this._loadWorkerMessages(swarm.id, member.name);
    if (messages.length === 0) {
      messages.push({ role: 'system', content: this._buildWorkerSystemPrompt(swarm, member) });
    }
    messages.push({
      role: 'user',
      content: `New board messages:\n\n${formatBoardPostsForPrompt(unread)}`,
    });
    member.last_read_seq = unread[unread.length - 1].seq;
    member.pending_wake = false;
    this._saveWorkerMessages(swarm.id, member.name, messages);
    this._scheduleWorkerTurn(swarm, member, messages);
  }

  async _runWorkerTurn(swarm, member, messages) {
    const key = `${swarm.id}:${member.name}`;
    const controller = new AbortController();
    this.activeControllers.set(key, controller);

    const toolkit = createWorkerToolkit({
      workspacePath: member.workspace_path,
      mode: member.mode,
      boardApi: {
        post: (text) => {
          const post = this._appendBoardPost(swarm, member.name, text);
          const woken = this._routeMentions(swarm, post);
          return { seq: post.seq, woken };
        },
        read: (since = 0) => ({
          head: swarm.board.length,
          posts: swarm.board.filter((p) => p.seq > since),
        }),
      },
    });

    let postedBoardThisTurn = false;
    const maxSteps = member.max_steps || DEFAULT_MAX_STEPS;

    try {
      let finalReply = '';
      for (let step = 0; step < maxSteps; step++) {
        if (controller.signal.aborted || member.state === 'killed') {
          return;
        }

        const completion = await this.client.chatCompletions({
          model: member.model,
          messages,
          tools: toolkit.toolDefs,
          reasoning_effort: member.reasoning_effort || undefined,
          sessionId: member.session_id,
          signal: controller.signal,
        });

        if (controller.signal.aborted || member.state === 'killed') {
          return;
        }

        const usage = completion?.usage;
        if (usage) {
          member.usage.prompt_tokens += usage.prompt_tokens || 0;
          member.usage.completion_tokens += usage.completion_tokens || 0;
          member.usage.total_tokens += usage.total_tokens || 0;
        }

        const choice = completion?.choices?.[0];
        const msg = choice?.message;
        if (!msg) {
          throw new Error('Gateway returned empty choices[0].message');
        }

        const assistantMsg = {
          role: 'assistant',
          content: msg.content ?? null,
        };
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
          assistantMsg.tool_calls = msg.tool_calls;
        }
        messages.push(assistantMsg);
        member.steps += 1;
        member.updated_at = nowIso();
        this._saveWorkerMessages(swarm.id, member.name, messages);
        this._saveMembers(swarm);

        if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
          finalReply = typeof msg.content === 'string' ? msg.content.trim() : '';
          break;
        }

        for (const call of msg.tool_calls) {
          if (controller.signal.aborted || member.state === 'killed') return;
          const fnName = call?.function?.name;
          let toolResult;
          try {
            const parsedArgs = parseToolArgs(call?.function?.arguments);
            if (fnName === 'post_board') {
              postedBoardThisTurn = true;
            }
            toolResult = await toolkit.execute(fnName, parsedArgs, controller.signal);
          } catch (toolErr) {
            toolResult = { error: toolErr?.message || String(toolErr) };
          }
          member.tool_calls += 1;
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
          });
        }
        this._saveWorkerMessages(swarm.id, member.name, messages);
        this._saveMembers(swarm);

        if (step === maxSteps - 1) {
          finalReply = '[max_steps reached without final summary]';
        }
      }

      // Best-effort route inspection
      try {
        const routeInfo = await this.client.getRoute(member.session_id, controller.signal);
        if (routeInfo && routeInfo.route) {
          member.route = routeInfo.route;
        }
      } catch {
        // Non-fatal if /v1/magpie/route is unavailable
      }

      if (member.state === 'killed') return;

      member.state = 'waiting';
      member.updated_at = nowIso();
      this._saveMembers(swarm);

      if (finalReply && !postedBoardThisTurn && swarm.board.length < swarm.max_board_posts) {
        const post = this._appendBoardPost(swarm, member.name, `@coordinator ${finalReply}`);
        this._routeMentions(swarm, post);
      }

      this.emit(`swarm:${swarm.id}`, { type: 'worker_state', name: member.name, state: 'waiting' });

      // Process any mentions that arrived while this worker was mid-turn
      if (member.pending_wake && swarm.board.length < swarm.max_board_posts) {
        this._wakeWorkerWithUnread(swarm, member);
      }
    } catch (err) {
      if (controller.signal.aborted || member.state === 'killed') {
        return;
      }
      member.state = 'error';
      member.last_error = err?.message || String(err);
      member.is_quota_error = Boolean(err?.isQuotaError);
      member.updated_at = nowIso();
      this._saveMembers(swarm);

      if (swarm.board.length < swarm.max_board_posts) {
        const tag = member.is_quota_error ? '[quota_error]' : '[error]';
        this._appendBoardPost(swarm, member.name, `@coordinator ${tag} ${member.last_error}`);
      }
      this.emit(`swarm:${swarm.id}`, {
        type: 'worker_state',
        name: member.name,
        state: 'error',
        error: member.last_error,
      });
    }
  }

  /**
   * Add one or more workers (via `n` or `tasks`) to a swarm and launch them immediately.
   */
  async addWorker({
    swarm_id,
    name,
    model,
    brief,
    role = 'worker',
    mode,
    workspace,
    cwd,
    reasoning_effort,
    max_steps = DEFAULT_MAX_STEPS,
    fork,
    tasks,
    n,
  }) {
    const swarm = this._loadSwarm(swarm_id);
    const baseName = String(name || '').trim().toLowerCase();
    if (!WORKER_NAME_RE.test(baseName) || baseName === 'all' || baseName === 'coordinator') {
      throw new Error(`Invalid worker name "${name}": must match ^[a-z0-9][a-z0-9_-]{0,23}$ and not be "all" or "coordinator"`);
    }
    if (!brief || !String(brief).trim()) {
      throw new Error('brief is required');
    }

    const presets = this.getPresets();
    const roleHint = role && role !== 'worker' ? role : baseName;
    const resolvedPreset = resolvePresetForRole(presets, roleHint);
    const effectiveModel = String(model || resolvedPreset.model || '').trim();
    if (!effectiveModel) {
      throw new Error(
        `No model provided and no preset/default model configured for role "${roleHint}". Pick a model in the Magpie Swarm sidebar or pass model explicitly.`,
      );
    }
    const effectiveMode = mode !== undefined && mode !== '' ? mode : resolvedPreset.mode || 'readonly';
    const effectiveWorkspace =
      workspace !== undefined && workspace !== '' ? workspace : resolvedPreset.workspace || 'inherit';
    const effectiveEffort =
      reasoning_effort !== undefined
        ? reasoning_effort
        : resolvedPreset.reasoning_effort || undefined;

    if (effectiveMode !== 'readonly' && effectiveMode !== 'readwrite') {
      throw new Error(`Invalid mode "${effectiveMode}": must be "readonly" or "readwrite"`);
    }
    if (effectiveWorkspace !== 'inherit' && effectiveWorkspace !== 'worktree') {
      throw new Error(`Invalid workspace "${effectiveWorkspace}": must be "inherit" or "worktree"`);
    }

    const isNative = isNativeModel(effectiveModel);
    const nativeTier = isNative ? parseNativeModelTier(effectiveModel) : null;

    if (isNative && !this.nativeLauncher) {
      return {
        backend: 'antigravity_native',
        model: effectiveModel,
        native_tier: nativeTier,
        name: baseName,
        role: String(role || 'worker'),
        mode: effectiveMode,
        workspace: effectiveWorkspace,
        brief: String(brief).trim(),
        action_required: `Delegate this worker to Antigravity built-in invoke_subagent (Model: "${nativeTier}") or native /swarm instead of the Magpie HTTP gateway.`,
      };
    }

    if (!isNative) {
      await this._validateModel(effectiveModel);
    }

    let forkMessages = null;
    if (fork) {
      const forkName = String(fork).trim().toLowerCase();
      if (!swarm.members[forkName]) {
        throw new Error(`Cannot fork unknown worker "${fork}"`);
      }
      forkMessages = JSON.parse(JSON.stringify(this._loadWorkerMessages(swarm.id, forkName)));
    }

    const baseCwd = path.resolve(cwd || swarm.cwd);
    if (!fs.existsSync(baseCwd) || !fs.statSync(baseCwd).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${baseCwd}`);
    }

    const specs = [];
    if (Array.isArray(tasks) && tasks.length > 0) {
      tasks.forEach((slice, idx) => {
        specs.push({
          workerName: `${baseName}-${idx + 1}`,
          groupPrefix: baseName,
          workerBrief: `${String(brief).trim()}\n\nAssigned slice:\n${String(slice)}`,
        });
      });
    } else if (Number.isInteger(n) && n > 1) {
      for (let i = 1; i <= n; i++) {
        specs.push({
          workerName: `${baseName}-${i}`,
          groupPrefix: baseName,
          workerBrief: String(brief).trim(),
        });
      }
    } else {
      specs.push({
        workerName: baseName,
        groupPrefix: null,
        workerBrief: String(brief).trim(),
      });
    }

    for (const spec of specs) {
      if (!WORKER_NAME_RE.test(spec.workerName)) {
        throw new Error(`Expanded worker name "${spec.workerName}" exceeds 24 chars or has invalid syntax`);
      }
      if (swarm.members[spec.workerName]) {
        throw new Error(`Worker already exists in swarm ${swarm.id}: ${spec.workerName}`);
      }
    }

    const spawned = [];
    for (const spec of specs) {
      let workerWorkspacePath = baseCwd;
      let branchName = null;

      if (effectiveWorkspace === 'worktree') {
        const worktreeDir = path.join(this._swarmDir(swarm.id), 'worktrees', spec.workerName);
        fs.mkdirSync(path.dirname(worktreeDir), { recursive: true });
        branchName = `magpie-swarm-${swarm.id}-${spec.workerName}-${crypto.randomBytes(2).toString('hex')}`;
        try {
          execFileSync('git', ['worktree', 'add', '-b', branchName, worktreeDir], {
            cwd: baseCwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (gitErr) {
          const detail = gitErr?.stderr || gitErr?.message || String(gitErr);
          throw new Error(`Failed to create git worktree at ${baseCwd}: ${detail}`);
        }
        workerWorkspacePath = worktreeDir;
      }

      const member = {
        name: spec.workerName,
        group_prefix: spec.groupPrefix,
        backend: isNative ? 'antigravity' : 'magpie',
        conversation_id: null,
        model: effectiveModel,
        reasoning_effort: effectiveEffort ? String(effectiveEffort).trim() : null,
        role: String(role || 'worker'),
        mode: effectiveMode,
        workspace_mode: effectiveWorkspace,
        workspace_path: workerWorkspacePath,
        branch_name: branchName,
        state: 'waiting',
        session_id: `magpie-swarm-${swarm.id}-${spec.workerName}-${crypto.randomBytes(3).toString('hex')}`,
        max_steps: Math.max(1, Math.min(60, Number.parseInt(max_steps, 10) || DEFAULT_MAX_STEPS)),
        steps: 0,
        tool_calls: 0,
        last_read_seq: 0,
        pending_wake: false,
        last_error: null,
        is_quota_error: false,
        route: null,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        updated_at: nowIso(),
      };

      swarm.members[member.name] = member;
      const post = this._appendBoardPost(swarm, 'coordinator', `@${member.name} ${spec.workerBrief}`);
      member.last_read_seq = post.seq;

      if (isNative && this.nativeLauncher) {
        try {
          const launched = await this.nativeLauncher({
            swarm_id: swarm.id,
            name: member.name,
            model: effectiveModel,
            tier: nativeTier,
            brief: spec.workerBrief,
            cwd: workerWorkspacePath,
            role: member.role,
            mode: effectiveMode,
          });
          member.conversation_id = launched?.conversation_id || null;
          member.updated_at = nowIso();
          this._saveMembers(swarm);
          this._appendBoardPost(
            swarm,
            member.name,
            `[antigravity_native] Started native conversation (${nativeTier})${member.conversation_id ? `: ${member.conversation_id}` : ''}`,
          );
        } catch (launchErr) {
          member.state = 'error';
          member.last_error = launchErr?.message || String(launchErr);
          member.updated_at = nowIso();
          this._saveMembers(swarm);
          this._appendBoardPost(swarm, member.name, `@coordinator [error] ${member.last_error}`);
        }
      } else {
        const sysPrompt = this._buildWorkerSystemPrompt(swarm, member);
        let initialMessages;
        if (forkMessages && forkMessages.length > 0) {
          const cloned = JSON.parse(JSON.stringify(forkMessages));
          if (cloned[0]?.role === 'system') {
            cloned[0].content = sysPrompt;
          } else {
            cloned.unshift({ role: 'system', content: sysPrompt });
          }
          cloned.push({ role: 'user', content: `New assignment (#${post.seq}):\n${spec.workerBrief}` });
          initialMessages = cloned;
        } else {
          initialMessages = [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: `Assignment (#${post.seq}):\n${spec.workerBrief}` },
          ];
        }

        this._saveWorkerMessages(swarm.id, member.name, initialMessages);
        this._saveMembers(swarm);
        this._scheduleWorkerTurn(swarm, member, initialMessages);
      }

      spawned.push({
        name: member.name,
        backend: member.backend,
        conversation_id: member.conversation_id,
        model: member.model,
        mode: member.mode,
        workspace_mode: member.workspace_mode,
        workspace_path: member.workspace_path,
        branch_name: member.branch_name,
        session_id: member.session_id,
        brief_seq: post.seq,
      });
    }

    return {
      swarm_id: swarm.id,
      added: spawned,
    };
  }

  /**
   * Post a message on the swarm board and wake mentioned workers.
   */
  postMessage({ swarm_id, text, from = 'coordinator' }) {
    const swarm = this._loadSwarm(swarm_id);
    const body = String(text || '').trim();
    if (!body) throw new Error('text is required');
    const post = this._appendBoardPost(swarm, String(from || 'coordinator'), body);
    const woken = this._routeMentions(swarm, post);
    return {
      swarm_id: swarm.id,
      seq: post.seq,
      woken,
    };
  }

  /**
   * Read board messages after `since`.
   */
  readBoard({ swarm_id, since = 0, limit = 100 }) {
    const swarm = this._loadSwarm(swarm_id);
    const minSeq = Number.parseInt(since ?? 0, 10) || 0;
    const maxItems = Math.max(1, Math.min(500, Number.parseInt(limit ?? 100, 10) || 100));
    const filtered = swarm.board.filter((p) => p.seq > minSeq);
    const sliced = filtered.slice(0, maxItems);
    return {
      swarm_id: swarm.id,
      head: swarm.board.length,
      truncated: filtered.length > sliced.length,
      posts: sliced,
    };
  }

  /**
   * Return current status of the swarm and all its members.
   */
  getStatus({ swarm_id }) {
    const swarm = this._loadSwarm(swarm_id);
    const members = Object.values(swarm.members).map((m) => ({
      name: m.name,
      backend: m.backend || 'magpie',
      conversation_id: m.conversation_id || null,
      role: m.role,
      model: m.model,
      reasoning_effort: m.reasoning_effort,
      mode: m.mode,
      workspace_mode: m.workspace_mode,
      workspace_path: m.workspace_path,
      branch_name: m.branch_name,
      state: m.state,
      steps: m.steps,
      tool_calls: m.tool_calls,
      last_read_seq: m.last_read_seq,
      pending_wake: m.pending_wake,
      last_error: m.last_error,
      is_quota_error: m.is_quota_error,
      route: m.route,
      usage: m.usage,
      updated_at: m.updated_at,
    }));
    const workingCount = members.filter((m) => m.state === 'working').length;
    return {
      swarm_id: swarm.id,
      title: swarm.title,
      cwd: swarm.cwd,
      head: swarm.board.length,
      all_idle: members.length > 0 && workingCount === 0,
      working_count: workingCount,
      members,
    };
  }

  /**
   * Event-driven wait for new board posts, coordinator mentions, or all workers becoming idle.
   */
  waitForActivity({ swarm_id, since = 0, wait_for = 'any_post', timeout_seconds = 60 }) {
    const swarm = this._loadSwarm(swarm_id);
    const minSeq = Number.parseInt(since ?? 0, 10) || 0;
    const timeoutMs = Math.max(100, Math.min(300000, (Number(timeout_seconds) || 60) * 1000));

    const isSatisfied = () => {
      const newPosts = swarm.board.filter((p) => p.seq > minSeq);
      if (wait_for === 'any_post') {
        return newPosts.length > 0;
      }
      if (wait_for === 'mention_coordinator') {
        return newPosts.some((p) => {
          if (p.agent === 'coordinator') return false;
          const mentions = extractMentions(p.text);
          return mentions.includes('coordinator') || mentions.includes('all');
        });
      }
      if (wait_for === 'idle') {
        const list = Object.values(swarm.members);
        return list.length > 0 && list.every((m) => m.state !== 'working');
      }
      throw new Error(`Invalid wait_for "${wait_for}": expected "any_post", "mention_coordinator", or "idle"`);
    };

    const snapshot = (timedOut) => ({
      swarm_id: swarm.id,
      timed_out: timedOut,
      head: swarm.board.length,
      new_posts: swarm.board.filter((p) => p.seq > minSeq),
      status: this.getStatus({ swarm_id: swarm.id }),
    });

    if (isSatisfied()) {
      return Promise.resolve(snapshot(false));
    }

    return new Promise((resolve) => {
      const eventName = `swarm:${swarm.id}`;
      let done = false;

      const cleanup = () => {
        clearTimeout(timer);
        this.off(eventName, onEvent);
      };

      const onEvent = () => {
        if (done) return;
        if (isSatisfied()) {
          done = true;
          cleanup();
          resolve(snapshot(false));
        }
      };

      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cleanup();
        resolve(snapshot(true));
      }, timeoutMs);

      this.on(eventName, onEvent);
    });
  }

  /**
   * Switch a worker's Magpie model while preserving conversation history.
   */
  async setModel({ swarm_id, name, model, reasoning_effort, resume = true }) {
    const swarm = this._loadSwarm(swarm_id);
    const workerName = String(name || '').trim().toLowerCase();
    const member = swarm.members[workerName];
    if (!member) {
      throw new Error(`Worker not found: ${name}`);
    }
    if (member.state === 'killed') {
      throw new Error(`Cannot change model of killed worker: ${name}`);
    }
    if (member.state === 'working') {
      throw new Error(`Worker "${name}" is currently working; wait until idle or error before switching model`);
    }

    await this._validateModel(model);
    const previousModel = member.model;
    const wasError = member.state === 'error';

    member.model = String(model).trim();
    if (reasoning_effort !== undefined) {
      member.reasoning_effort = reasoning_effort ? String(reasoning_effort).trim() : null;
    }
    member.last_error = null;
    member.is_quota_error = false;
    member.updated_at = nowIso();
    this._saveMembers(swarm);

    let resumed = false;
    if (resume && (wasError || member.pending_wake)) {
      const messages = this._loadWorkerMessages(swarm.id, member.name);
      if (wasError && messages.length > 0) {
        // Re-run with preserved history (plus any unread posts since last read)
        const unread = swarm.board.filter((p) => p.seq > (member.last_read_seq || 0));
        if (unread.length > 0) {
          messages.push({
            role: 'user',
            content: `Board updates while paused:\n\n${formatBoardPostsForPrompt(unread)}`,
          });
          member.last_read_seq = unread[unread.length - 1].seq;
        }
        member.pending_wake = false;
        this._saveWorkerMessages(swarm.id, member.name, messages);
        this._scheduleWorkerTurn(swarm, member, messages);
        resumed = true;
      } else if (member.pending_wake) {
        this._wakeWorkerWithUnread(swarm, member);
        resumed = true;
      }
    }

    return {
      swarm_id: swarm.id,
      name: member.name,
      previous_model: previousModel,
      model: member.model,
      reasoning_effort: member.reasoning_effort,
      resumed,
    };
  }

  /**
   * Kill a worker (or a whole `<name>-1..k` group) and optionally remove its git worktree.
   */
  killWorker({ swarm_id, name, cleanup_worktree = false }) {
    const swarm = this._loadSwarm(swarm_id);
    const target = String(name || '').trim().toLowerCase();
    let targets = [];
    if (swarm.members[target]) {
      targets = [swarm.members[target]];
    } else {
      targets = Object.values(swarm.members).filter((m) => m.group_prefix === target);
    }
    if (targets.length === 0) {
      throw new Error(`Worker or group not found: ${name}`);
    }

    const killed = [];
    for (const member of targets) {
      const key = `${swarm.id}:${member.name}`;
      const controller = this.activeControllers.get(key);
      if (controller) {
        controller.abort(new Error('Worker killed'));
      }
      member.state = 'killed';
      member.pending_wake = false;
      member.updated_at = nowIso();

      let worktreeRemoved = false;
      if (cleanup_worktree && member.workspace_mode === 'worktree' && fs.existsSync(member.workspace_path)) {
        try {
          execFileSync('git', ['worktree', 'remove', '--force', member.workspace_path], {
            cwd: swarm.cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          worktreeRemoved = true;
        } catch (err) {
          process.stderr.write(`[magpie-swarm] worktree cleanup warning for ${member.name}: ${err.message}\n`);
        }
      }
      killed.push({ name: member.name, worktree_removed: worktreeRemoved });
    }

    this._saveMembers(swarm);
    this.emit(`swarm:${swarm.id}`, { type: 'worker_state', name: target, state: 'killed' });
    return { swarm_id: swarm.id, killed };
  }

  /**
   * Run a one-shot standalone subagent on a chosen Magpie gateway model and return its result.
   */
  async runOneShot({
    model,
    prompt,
    cwd,
    mode = 'readonly',
    reasoning_effort,
    max_steps = DEFAULT_MAX_STEPS,
    system_prompt,
  }) {
    if (!prompt || !String(prompt).trim()) {
      throw new Error('prompt is required');
    }
    if (mode !== 'readonly' && mode !== 'readwrite') {
      throw new Error(`Invalid mode "${mode}": must be "readonly" or "readwrite"`);
    }
    const presets = this.getPresets();
    const resolvedModel = String(model || presets.default_model || '').trim();
    if (!resolvedModel) {
      throw new Error(
        'No model provided and no default_model saved in presets. Pick a model in the Magpie Swarm sidebar or pass model explicitly.',
      );
    }
    const resolvedEffort =
      reasoning_effort !== undefined
        ? reasoning_effort
        : presets.default_reasoning_effort || undefined;

    if (isNativeModel(resolvedModel)) {
      const tier = parseNativeModelTier(resolvedModel);
      return {
        backend: 'antigravity_native',
        model: resolvedModel,
        native_tier: tier,
        action_required: `Use Antigravity built-in invoke_subagent with Model="${tier}" for this antigravity/* model.`,
      };
    }

    await this._validateModel(resolvedModel);

    const workspacePath = path.resolve(cwd || process.cwd());
    if (!fs.existsSync(workspacePath) || !fs.statSync(workspacePath).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${workspacePath}`);
    }

    const sessionId = `magpie-subagent-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const toolkit = createWorkerToolkit({ workspacePath, mode, boardApi: null });
    const sysText =
      system_prompt ||
      [
        'You are a focused subagent executing a single delegated task.',
        `Workspace directory: ${workspacePath}`,
        `Tool mode: ${mode}.`,
        'Use the provided workspace tools when needed, then return a concise, factual final answer.',
      ].join('\n');

    const messages = [
      { role: 'system', content: sysText },
      { role: 'user', content: String(prompt) },
    ];

    const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    let steps = 0;
    let toolCalls = 0;
    let reply = '';
    const limit = Math.max(1, Math.min(60, Number.parseInt(max_steps, 10) || DEFAULT_MAX_STEPS));

    for (let step = 0; step < limit; step++) {
      const completion = await this.client.chatCompletions({
        model: resolvedModel,
        messages,
        tools: toolkit.toolDefs,
        reasoning_effort: resolvedEffort ? String(resolvedEffort).trim() : undefined,
        sessionId,
      });

      if (completion?.usage) {
        usage.prompt_tokens += completion.usage.prompt_tokens || 0;
        usage.completion_tokens += completion.usage.completion_tokens || 0;
        usage.total_tokens += completion.usage.total_tokens || 0;
      }

      const msg = completion?.choices?.[0]?.message;
      if (!msg) {
        throw new Error('Gateway returned empty choices[0].message');
      }

      const assistantMsg = { role: 'assistant', content: msg.content ?? null };
      if (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        assistantMsg.tool_calls = msg.tool_calls;
      }
      messages.push(assistantMsg);
      steps += 1;

      if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
        reply = typeof msg.content === 'string' ? msg.content.trim() : '';
        break;
      }

      for (const call of msg.tool_calls) {
        let toolResult;
        try {
          const parsedArgs = parseToolArgs(call?.function?.arguments);
          toolResult = await toolkit.execute(call?.function?.name, parsedArgs);
        } catch (err) {
          toolResult = { error: err?.message || String(err) };
        }
        toolCalls += 1;
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
        });
      }

      if (step === limit - 1) {
        reply = '[max_steps reached without final summary]';
      }
    }

    let route = null;
    try {
      const routeRes = await this.client.getRoute(sessionId);
      route = routeRes?.route || null;
    } catch {
      route = null;
    }

    return {
      model: resolvedModel,
      session_id: sessionId,
      route,
      reply,
      steps,
      tool_calls: toolCalls,
      usage,
    };
  }

  /**
   * Abort all in-flight worker turns cleanly.
   */
  shutdown() {
    for (const controller of this.activeControllers.values()) {
      controller.abort(new Error('Server shutting down'));
    }
    this.activeControllers.clear();
  }
}
