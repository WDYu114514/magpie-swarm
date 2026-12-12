import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALL,
  MAIN,
  activeAt,
  channelOf,
  channelRegistry,
  controlOf,
  effectiveChannels,
  isValidChannelName,
  memberView,
  mentions,
  mentionsIn,
  mentionsOf,
} from './channels.mjs';
import { normalizeAvatarInput, resolveAvatar, resolveStateAvatar } from './avatars.mjs';
import { isNativeModel, parseNativeModelTier } from './native-models.mjs';
import { readPresets, resolvePresetForRole, writePresets } from './presets.mjs';
import { createWorkerToolkit } from './worker-tools.mjs';

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const SWARM_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_MAX_STEPS = 20;
const DEFAULT_MAX_BOARD_POSTS = 200;
const VIEW_MAX_BYTES = 64 * 1024;
const DEFAULT_MONITOR_INTERVAL_MS = 180_000;
const STUCK_MS = 10 * 60 * 1000;
const SLEEP_ARR = new Int32Array(new SharedArrayBuffer(4));

function syncSleepMs(ms) {
  Atomics.wait(SLEEP_ARR, 0, 0, ms);
}

export function defaultStateDir() {
  if (process.env.MAGPIE_SWARM_STATE_DIR && process.env.MAGPIE_SWARM_STATE_DIR.trim()) {
    return path.resolve(process.env.MAGPIE_SWARM_STATE_DIR);
  }
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'magpie-swarm');
}

function nowIso() {
  return new Date().toISOString();
}

function formatBoardPostsForPrompt(posts, { maxPerPostChars = 0, maxTotalChars = 0 } = {}) {
  const formatted = posts.map((p) => {
    const ch = channelOf(p);
    const chTag = ch !== MAIN ? ` #${ch}` : '';
    let body = String(p.text || '');
    if (maxPerPostChars > 0 && body.length > maxPerPostChars) {
      body = `${body.slice(0, maxPerPostChars)}\n... [truncated; use read_board for full text]`;
    }
    return `[#${p.seq} @${p.agent}${chTag} ${p.time}]\n${body}`;
  });
  let joined = formatted.join('\n\n---\n\n');
  if (maxTotalChars > 0 && joined.length > maxTotalChars) {
    const notice = '[Earlier board updates omitted; use read_board(since=N) if needed]\n\n';
    const budget = Math.max(200, maxTotalChars - notice.length);
    const kept = [];
    let used = 0;
    for (let i = formatted.length - 1; i >= 0; i--) {
      const part = formatted[i];
      const sep = kept.length > 0 ? 7 : 0;
      if (kept.length > 0 && used + sep + part.length > budget) break;
      kept.unshift(part);
      used += sep + part.length;
    }
    if (kept.length === 0 && formatted.length > 0) {
      joined = `${notice}${formatted[formatted.length - 1].slice(-budget)}`;
    } else {
      joined = `${notice}${kept.join('\n\n---\n\n')}`;
    }
  }
  return joined;
}

function appendUserMessage(messages, content) {
  const text = String(content || '');
  if (!text) return;
  if (messages.length > 0 && messages[messages.length - 1]?.role === 'user') {
    const prev = messages[messages.length - 1].content;
    messages[messages.length - 1].content = prev ? `${prev}\n\n${text}` : text;
  } else {
    messages.push({ role: 'user', content: text });
  }
}

function isCoordinatorDonePost(post) {
  return Boolean(
    post &&
      post.agent === 'coordinator' &&
      !controlOf(post) &&
      /^\s*\[done\](?:\s|$|[:：,.，。!！\-—])/i.test(String(post.text || '')),
  );
}

function isErrorOrStallPost(post) {
  return Boolean(
    post && /^\s*(?:@[a-z0-9_-]+\s+)*\[(error|stall)\]/i.test(String(post.text || '')),
  );
}

function isMonitorDoneDormant(swarm) {
  let lastDoneSeq = 0;
  for (let i = swarm.board.length - 1; i >= 0; i--) {
    if (isCoordinatorDonePost(swarm.board[i])) {
      lastDoneSeq = swarm.board[i].seq;
      break;
    }
  }
  if (!lastDoneSeq) return false;

  for (const p of swarm.board) {
    if (p.seq <= lastDoneSeq || controlOf(p)) continue;
    const text = String(p.text || '');
    if ((mentions(text, 'monitor') || /\bmonitor\b/i.test(text)) && /\bresume\b/i.test(text)) {
      return false;
    }
    if (p.agent === 'coordinator' && !isCoordinatorDonePost(p) && !isErrorOrStallPost(p)) {
      return false;
    }
  }
  return true;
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

export function roleOf(name, m) {
  const r = typeof m?.role === 'string' ? m.role : '';
  if (r && r !== 'worker') return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ''));
  return match ? match[1] : r || 'worker';
}

export function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return r === 'narrator' || r === 'monitor';
}

function normalizeWorkspaceMode(raw) {
  if (!raw || raw === '') return 'inherit';
  if (raw === 'worktree') return 'share';
  return raw;
}

/**
 * Manages Magpie & Antigravity-native subagents and full native-parity parallel swarms.
 */
export class SwarmManager extends EventEmitter {
  /**
   * @param {{
   *   client: import('./magpie-client.mjs').MagpieClient,
   *   stateDir?: string,
   *   nativeLauncher?: Function,
   *   monitorIntervalMs?: number,
   * }} options
   */
  constructor({ client, stateDir, nativeLauncher, monitorIntervalMs } = {}) {
    super();
    this.setMaxListeners(100);
    this.client = client;
    this.stateDir = stateDir ? path.resolve(stateDir) : defaultStateDir();
    this.nativeLauncher = typeof nativeLauncher === 'function' ? nativeLauncher : null;
    this.monitorIntervalMs =
      Number.isFinite(monitorIntervalMs) && monitorIntervalMs > 0
        ? monitorIntervalMs
        : DEFAULT_MONITOR_INTERVAL_MS;
    this.swarms = new Map();
    this.activeControllers = new Map(); // `${swarmId}:${workerName}` -> AbortController
    this.runningTurns = new Map(); // `${swarmId}:${workerName}` -> Promise
    this.monitorTimers = new Map(); // `${swarmId}:${monitorName}` -> IntervalId
    this.monitorStates = new Map(); // `${swarmId}:${monitorName}` -> monitor tracking state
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

  _viewFile(swarmId) {
    return path.join(this._swarmDir(swarmId), 'view.json');
  }

  _prefsFile(swarmId) {
    return path.join(this._swarmDir(swarmId), 'prefs.md');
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

  _statStamp(filePath) {
    try {
      const stat = fs.statSync(filePath);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return '';
    }
  }

  _writeFileAtomic(filePath, content) {
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, content, 'utf8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch {
      try {
        fs.writeFileSync(filePath, content, 'utf8');
      } finally {
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }

  _readBoardFromDisk(boardPath) {
    const board = [];
    if (fs.existsSync(boardPath)) {
      const lines = fs.readFileSync(boardPath, 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          board.push(JSON.parse(line));
        } catch {
          // Ignore partial or malformed trailing line from concurrent append
        }
      }
    }
    return board;
  }

  _withSwarmLock(swarmId, fn) {
    const dir = this._swarmDir(swarmId);
    fs.mkdirSync(dir, { recursive: true });
    const lockDir = path.join(dir, '.lock');
    const deadline = Date.now() + 4000;
    let acquired = false;
    while (!acquired) {
      try {
        fs.mkdirSync(lockDir);
        acquired = true;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          try {
            const st = fs.statSync(lockDir);
            if (Date.now() - st.mtimeMs > 5000) {
              fs.rmSync(lockDir, { recursive: true, force: true });
              continue;
            }
          } catch {
            // Lock released concurrently
            continue;
          }
          if (Date.now() >= deadline) {
            break;
          }
          syncSleepMs(5);
        } else {
          throw err;
        }
      }
    }
    try {
      return fn();
    } finally {
      if (acquired) {
        try {
          fs.rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore lock cleanup errors
        }
      }
    }
  }

  _isMemberKilledOnDisk(swarmId, workerName) {
    const mem = this.swarms.get(swarmId)?.members?.[workerName];
    if (mem && (mem.state === 'killed' || mem.killed)) return true;
    const membersPath = this._membersFile(swarmId);
    if (!fs.existsSync(membersPath)) return false;
    try {
      const meta = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
      const dm = meta?.members?.[workerName];
      return Boolean(dm && (dm.state === 'killed' || dm.killed));
    } catch {
      return false;
    }
  }

  _loadSwarm(swarmId) {
    const membersPath = this._membersFile(swarmId);
    const boardPath = this._boardFile(swarmId);

    if (this.swarms.has(swarmId)) {
      const cached = this.swarms.get(swarmId);
      const membersStamp = this._statStamp(membersPath);
      const boardStamp = this._statStamp(boardPath);
      if (membersStamp && membersStamp !== cached.membersStamp) {
        try {
          const meta = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
          cached.title = meta.title || cached.title;
          cached.cwd = meta.cwd || cached.cwd;
          cached.conversation_id = meta.conversation_id || cached.conversation_id || null;
          cached.created_at = meta.created_at || cached.created_at;
          cached.max_board_posts = meta.max_board_posts || DEFAULT_MAX_BOARD_POSTS;
          cached.channels = Array.isArray(meta.channels) ? meta.channels : channelRegistry(cached.board);
          const diskMembers = meta.members || {};
          for (const [mName, dm] of Object.entries(diskMembers)) {
            const turnKey = `${swarmId}:${mName}`;
            if (!this.runningTurns.has(turnKey)) {
              cached.members[mName] = dm;
            } else if (dm && (dm.state === 'killed' || dm.killed)) {
              cached.members[mName].state = 'killed';
              cached.members[mName].killed = true;
              const ctrl = this.activeControllers.get(turnKey);
              if (ctrl && !ctrl.signal.aborted) {
                ctrl.abort(new Error('Worker killed remotely'));
              }
            }
          }
          for (const mName of Object.keys(cached.members)) {
            if (!Object.prototype.hasOwnProperty.call(diskMembers, mName) && !this.runningTurns.has(`${swarmId}:${mName}`)) {
              delete cached.members[mName];
            }
          }
          cached.membersStamp = membersStamp;
        } catch {
          // Keep existing cached snapshot on transient concurrent write
        }
      }
      if (boardStamp && boardStamp !== cached.boardStamp) {
        cached.board = this._readBoardFromDisk(boardPath);
        if (!Array.isArray(cached.channels) || cached.channels.length === 0) {
          cached.channels = channelRegistry(cached.board);
        }
        cached.boardStamp = boardStamp;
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
      conversation_id: meta.conversation_id || null,
      created_at: meta.created_at,
      max_board_posts: meta.max_board_posts || DEFAULT_MAX_BOARD_POSTS,
      channels: Array.isArray(meta.channels) ? meta.channels : channelRegistry(board),
      members: meta.members || {},
      board,
      membersStamp: this._statStamp(membersPath),
      boardStamp: this._statStamp(boardPath),
    };
    this.swarms.set(swarmId, swarm);
    return swarm;
  }

  _saveMembers(swarm, { dirtyMembers = null, dirtyMeta = false, allowKill = false } = {}) {
    const dir = this._swarmDir(swarm.id);
    fs.mkdirSync(path.join(dir, 'workers'), { recursive: true });
    const file = this._membersFile(swarm.id);
    this._withSwarmLock(swarm.id, () => {
      let diskMeta = null;
      if (fs.existsSync(file)) {
        try {
          diskMeta = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch {
          diskMeta = null;
        }
      }
      if (diskMeta && typeof diskMeta === 'object') {
        if (!dirtyMeta) {
          swarm.title = diskMeta.title || swarm.title;
          if (Array.isArray(diskMeta.channels)) swarm.channels = diskMeta.channels;
          if (diskMeta.conversation_id !== undefined) swarm.conversation_id = diskMeta.conversation_id;
        }
        const diskMembers = diskMeta.members || {};
        const dirtySet = Array.isArray(dirtyMembers) ? new Set(dirtyMembers) : null;
        for (const [mName, dm] of Object.entries(diskMembers)) {
          const local = swarm.members[mName];
          if (!local) {
            swarm.members[mName] = dm;
            continue;
          }
          // Never un-kill a tombstone written by another process
          if ((dm.state === 'killed' || dm.killed) && !(allowKill && dirtySet?.has(mName))) {
            local.state = 'killed';
            local.killed = true;
            local.updated_at = dm.updated_at || local.updated_at;
            continue;
          }
          if (this.runningTurns.has(`${swarm.id}:${mName}`)) {
            continue;
          }
          if (dirtySet && !dirtySet.has(mName)) {
            swarm.members[mName] = dm;
          }
        }
      }
      const payload = {
        id: swarm.id,
        title: swarm.title,
        cwd: swarm.cwd,
        conversation_id: swarm.conversation_id || null,
        created_at: swarm.created_at,
        max_board_posts: swarm.max_board_posts,
        channels: swarm.channels || [],
        members: swarm.members,
      };
      this._writeFileAtomic(file, JSON.stringify(payload, null, 2));
      swarm.membersStamp = this._statStamp(file);
    });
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
    this._writeFileAtomic(file, JSON.stringify({ messages }, null, 2));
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
   * List persisted swarms under `stateDir`, optionally filtered by `conversation_id`, sorted newest-first.
   */
  listSwarms({ conversation_id } = {}) {
    if (!fs.existsSync(this.stateDir)) return [];
    const filterConvId = conversation_id ? String(conversation_id).trim() : '';
    const entries = fs.readdirSync(this.stateDir, { withFileTypes: true });
    const summaries = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!SWARM_ID_RE.test(entry.name)) continue;
      const membersPath = path.join(this.stateDir, entry.name, 'members.json');
      if (!fs.existsSync(membersPath)) continue;
      try {
        const swarm = this._loadSwarm(entry.name);
        if (filterConvId && swarm.conversation_id !== filterConvId) continue;
        const memberList = Object.values(swarm.members || {});
        const nonCoordinator = memberList.filter((m) => roleOf(m.name, m) !== 'coordinator');
        const workingCount = nonCoordinator.filter((m) => m.state === 'working').length;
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
          conversation_id: swarm.conversation_id || null,
          created_at: swarm.created_at,
          updated_at: updatedAt,
          head: swarm.board.length,
          member_count: nonCoordinator.length,
          working_count: workingCount,
          channels: (swarm.channels || []).filter((c) => !c.archived).map((c) => c.name),
        });
      } catch {
        // Ignore malformed directories
      }
    }
    summaries.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    return summaries;
  }

  /**
   * Create and initialize a new swarm with a coordinator member and empty channel registry.
   */
  createSwarm({ swarm_id, title, cwd, conversation_id } = {}) {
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

    const presets = this.getPresets();
    const createdAt = nowIso();
    const convId =
      conversation_id && String(conversation_id).trim()
        ? String(conversation_id).trim()
        : process.env.ANTIGRAVITY_CONVERSATION_ID && process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
          ? process.env.ANTIGRAVITY_CONVERSATION_ID.trim()
          : null;
    const swarm = {
      id,
      title: String(title || id),
      cwd: resolvedCwd,
      conversation_id: convId,
      created_at: createdAt,
      max_board_posts: DEFAULT_MAX_BOARD_POSTS,
      channels: [],
      members: {
        coordinator: {
          name: 'coordinator',
          role: 'coordinator',
          backend: 'coordinator',
          conversation_id: null,
          model: presets.default_model || 'coordinator',
          reasoning_effort: presets.default_reasoning_effort || null,
          mode: 'readwrite',
          workspace_mode: 'inherit',
          workspace_path: resolvedCwd,
          channels: [ALL],
          state: 'waiting',
          killed: false,
          steps: 0,
          tool_calls: 0,
          last_read_seq: 0,
          pending_wake: false,
          last_error: null,
          is_quota_error: false,
          route: null,
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          updated_at: createdAt,
        },
      },
      board: [],
      membersStamp: '',
      boardStamp: this._statStamp(this._boardFile(id)),
    };
    this.swarms.set(id, swarm);
    this._saveMembers(swarm, { dirtyMeta: true });
    return {
      swarm_id: swarm.id,
      title: swarm.title,
      cwd: swarm.cwd,
      conversation_id: swarm.conversation_id,
      state_dir: dir,
      created_at: swarm.created_at,
    };
  }

  /**
   * Update the swarm's title (`swarm{action:"title"}`).
   */
  setTitle({ swarm_id, title }) {
    const swarm = this._loadSwarm(swarm_id);
    const nextTitle = String(title || '').trim();
    if (!nextTitle) throw new Error('title is required');
    swarm.title = nextTitle;
    this._saveMembers(swarm, { dirtyMeta: true, dirtyMembers: [] });
    this.emit(`swarm:${swarm.id}`, { type: 'title', title: swarm.title });
    return { swarm_id: swarm.id, title: swarm.title };
  }

  /**
   * Manage swarm channels: create, subscribe, unsubscribe, list, archive.
   */
  manageChannel({ swarm_id, op, channel, topic = '', members = [], from = 'coordinator' } = {}) {
    const swarm = this._loadSwarm(swarm_id);
    const action = String(op || 'list').trim().toLowerCase();
    swarm.channels = Array.isArray(swarm.channels) ? swarm.channels : [];

    if (action === 'list') {
      const counts = new Map();
      for (const c of swarm.channels) counts.set(c.name, 0);
      for (const m of Object.values(swarm.members)) {
        if (m.state === 'killed') continue;
        for (const ch of Array.isArray(m.channels) ? m.channels : []) {
          if (counts.has(ch)) counts.set(ch, counts.get(ch) + 1);
        }
      }
      return {
        swarm_id: swarm.id,
        channels: swarm.channels.map((c) => ({
          ...c,
          subscribers: counts.get(c.name) || 0,
        })),
      };
    }

    const chName = String(channel || '').trim().toLowerCase();
    if (!isValidChannelName(chName)) {
      throw new Error(`Invalid channel name "${channel}": must match ^[a-z][a-z0-9-]{0,23}$ and not be main/all/here`);
    }

    if (action === 'create') {
      const existing = swarm.channels.find((c) => c.name === chName);
      if (existing) {
        if (existing.archived) {
          throw new Error(`Channel #${chName} is archived and cannot be recreated`);
        }
        return { swarm_id: swarm.id, channel: existing, created: false };
      }
      const entry = {
        name: chName,
        topic: String(topic || '').trim(),
        created_by: String(from || 'coordinator'),
        archived: false,
      };
      swarm.channels.push(entry);
      this._saveMembers(swarm, { dirtyMeta: true, dirtyMembers: [] });
      const post = this._appendBoardPost(swarm, entry.created_by, `Created channel #${chName}${entry.topic ? `: ${entry.topic}` : ''}`, {
        channel: MAIN,
        control: { op: 'create', channel: chName, topic: entry.topic },
      });
      return { swarm_id: swarm.id, channel: entry, created: true, seq: post.seq };
    }

    const targetCh = swarm.channels.find((c) => c.name === chName);
    if (!targetCh) {
      throw new Error(`Channel not found: #${chName}`);
    }

    if (action === 'archive') {
      if (!targetCh.archived) {
        targetCh.archived = true;
        this._saveMembers(swarm, { dirtyMeta: true, dirtyMembers: [] });
        this._appendBoardPost(swarm, String(from || 'coordinator'), `Archived channel #${chName}`, {
          channel: MAIN,
          control: { op: 'archive', channel: chName },
        });
      }
      return { swarm_id: swarm.id, channel: targetCh };
    }

    if (action === 'subscribe' || action === 'unsubscribe') {
      if (action === 'subscribe' && targetCh.archived) {
        throw new Error(`Cannot subscribe to archived channel #${chName}`);
      }
      const targetNames = (Array.isArray(members) ? members : [members])
        .map((n) => String(n || '').trim().toLowerCase())
        .filter(Boolean);
      if (targetNames.length === 0) {
        throw new Error('members is required for subscribe/unsubscribe');
      }

      const prev = {};
      const next = {};
      for (const name of targetNames) {
        const m = swarm.members[name];
        if (!m) throw new Error(`Unknown member "${name}"`);
        if (m.state === 'killed') throw new Error(`Member "${name}" is killed`);
        const cur = Array.isArray(m.channels) ? [...m.channels] : null;
        prev[name] = cur;
        let updated;
        if (action === 'subscribe') {
          const base = cur ? [...cur] : [];
          if (!base.includes(ALL) && !base.includes(chName)) base.push(chName);
          updated = base;
        } else {
          updated = cur ? cur.filter((c) => c !== chName) : [];
        }
        next[name] = updated;
        m.channels = updated;
        m.updated_at = nowIso();
      }
      this._saveMembers(swarm, { dirtyMembers: Object.keys(next) });
      const post = this._appendBoardPost(
        swarm,
        String(from || 'coordinator'),
        `${action === 'subscribe' ? 'Subscribed' : 'Unsubscribed'} ${targetNames.join(', ')} ${action === 'subscribe' ? 'to' : 'from'} #${chName}`,
        {
          channel: MAIN,
          control: { op: action, channel: chName, members: targetNames, prev, next },
        },
      );
      return { swarm_id: swarm.id, op: action, channel: chName, members: targetNames, seq: post.seq };
    }

    throw new Error(`Invalid channel op "${op}": expected create, subscribe, unsubscribe, list, or archive`);
  }

  _appendBoardPost(swarm, agent, text, { channel = MAIN, control = null } = {}) {
    const boardFile = this._boardFile(swarm.id);
    const entry = this._withSwarmLock(swarm.id, () => {
      const diskStamp = this._statStamp(boardFile);
      if (diskStamp && diskStamp !== swarm.boardStamp) {
        swarm.board = this._readBoardFromDisk(boardFile);
        swarm.boardStamp = diskStamp;
      }
      const prevMaxSeq = swarm.board.length > 0 ? Number(swarm.board[swarm.board.length - 1].seq) || swarm.board.length : 0;
      const seq = prevMaxSeq + 1;
      const nextEntry = {
        seq,
        agent,
        text: String(text || ''),
        time: nowIso(),
      };
      if (channel && channel !== MAIN) {
        nextEntry.channel = channel;
      }
      if (control) {
        nextEntry.control = control;
      }
      swarm.board.push(nextEntry);
      fs.appendFileSync(boardFile, JSON.stringify(nextEntry) + '\n', 'utf8');
      swarm.boardStamp = this._statStamp(boardFile);
      return nextEntry;
    });
    this.emit(`swarm:${swarm.id}`, { type: 'post', post: entry });
    return entry;
  }

  _routeMentions(swarm, post) {
    if (swarm.board.length >= swarm.max_board_posts) return [];
    if (controlOf(post)) return [];

    const active = activeAt(swarm.channels || [], swarm.board).pop() || null;
    const woken = [];

    for (const member of Object.values(swarm.members)) {
      if (member.state === 'killed') continue;
      if (member.name === post.agent) continue;

      const r = roleOf(member.name, member);
      if (r === 'coordinator') continue;

      // Narrator wakes on every non-control post across all channels
      if (r === 'narrator') {
        if (member.state === 'waiting') {
          woken.push(member.name);
          this._wakeWorkerWithUnread(swarm, member);
        } else if (member.state === 'working') {
          member.pending_wake = true;
          this._saveMembers(swarm, { dirtyMembers: [member.name] });
        }
        continue;
      }

      // Monitor goes dormant on coordinator [done], ignores late [error]/[stall] posts while done,
      // and wakes on explicit @monitor resume or a new non-[done] coordinator directive.
      if (r === 'monitor') {
        const mKey = `${swarm.id}:${member.name}`;
        let ms = this.monitorStates.get(mKey);
        const explicitlyMentioned = mentions(post.text, member.name) || mentions(post.text, 'monitor');
        if (isCoordinatorDonePost(post)) {
          if (!ms) {
            ms = {
              dormant: true,
              idleTicks: 0,
              lastHead: swarm.board.length,
              alertCounts: {},
              lastAlertKey: '',
              rePinged: {},
            };
            this.monitorStates.set(mKey, ms);
          } else {
            ms.dormant = true;
          }
          this._stopMonitorLoop(swarm.id, member.name);
        } else if (ms && ms.dormant) {
          if ((explicitlyMentioned && /resume/i.test(post.text)) || (!isMonitorDoneDormant(swarm) && !isErrorOrStallPost(post))) {
            ms.dormant = false;
            ms.idleTicks = 0;
            this._startMonitorLoop(swarm, member);
            woken.push(member.name);
          }
        } else if (explicitlyMentioned && /resume/i.test(post.text)) {
          this._startMonitorLoop(swarm, member);
          woken.push(member.name);
        }
        continue;
      }

      const effSet = effectiveChannels(r, member.channels, member.name);
      const targeted = mentionsIn(post.text, member.name, effSet, active);
      if (!targeted) continue;

      if (member.state === 'waiting') {
        woken.push(member.name);
        this._wakeWorkerWithUnread(swarm, member);
      } else if (member.state === 'working') {
        member.pending_wake = true;
        this._saveMembers(swarm, { dirtyMembers: [member.name] });
      }
    }
    return woken;
  }

  _buildWorkerSystemPrompt(swarm, member) {
    const r = roleOf(member.name, member);
    if (r === 'narrator') {
      return [
        `You are the swarm's narrator ("${member.name}") in swarm "${swarm.title}" (${swarm.id}).`,
        'You keep the user Overview (view.json and prefs.md) current using write_overview and read_overview, and read the board across all channels using read_board.',
        'NEVER call post_board, NEVER edit repository code, and NEVER run builds or commands.',
        'view.json schema (under 64 KB):',
        '- version: 1, as_of_seq: <highest seq read>, updated_at: <UTC ISO>, headline: <1 sentence>',
        '- goal: { title, line }, running_summary: <1 sentence>, phase: { label, index, total }',
        '- threads: [{ id, title, goal, now, workstreams: [<ws id>], attention: [<att id>] }]',
        '- workstreams: [{ id, title, owners, state (queued|active|blocked|review|done|failed), note, progress?: {done,total}, short?: {title,line}, refs: [{seq}|{member}] }]',
        '- attention: [{ id, kind (decision|failure|review|stuck|quota|error|fyi), severity (high|med|low), title, why, short?: {title,line}, refs, actions }]',
        '- milestones: [{ id, text, refs }], risks: [{ id, text, refs }], now: { [memberName]: "2-5 words" }',
        '- feedback_ack?: { through_seq, text } (only when coordinator posts "@narrator user feedback:" or "@narrator user feedback (default):")',
        'Cite >= 1 #seq or member on every item. After reading board updates, call write_overview whenever facts or feedback changed.',
      ].join('\n');
    }

    const chList = Array.isArray(member.channels) && member.channels.length > 0 ? member.channels.join(', ') : 'main';
    const parentTarget = member.added_by && member.added_by !== 'coordinator' ? `@${member.added_by}` : '@coordinator';
    return [
      `You are swarm worker "${member.name}" (role: ${member.role}) in swarm "${swarm.title}" (${swarm.id}).`,
      `Your workspace directory is: ${member.workspace_path}`,
      `Tool mode: ${member.mode}. Channels: ${chList}.`,
      member.mode === 'readonly'
        ? 'You may inspect files using read_file, list_dir, and search_text. You cannot write files or run shell commands.'
        : 'You may read, write, edit files, and run commands inside your workspace directory.',
      `Collaborate via post_board and read_board. @mention ${parentTarget} when your work is ready (starting final post with [done]) or blocked, or @mention the next peer directly.`,
      `If you finish without calling post_board, your final reply is automatically posted to ${parentTarget}.`,
    ].join('\n');
  }

  _scheduleWorkerTurn(swarm, member, messages) {
    const key = `${swarm.id}:${member.name}`;
    if (this.runningTurns.has(key)) {
      member.pending_wake = true;
      this._saveMembers(swarm, { dirtyMembers: [member.name] });
      return;
    }

    member.state = 'working';
    member.last_error = null;
    member.is_quota_error = false;
    member.updated_at = nowIso();
    this._saveMembers(swarm, { dirtyMembers: [member.name] });
    this.emit(`swarm:${swarm.id}`, { type: 'worker_state', name: member.name, state: 'working' });

    const controller = new AbortController();
    const promise = this._runWorkerTurn(swarm, member, messages, controller)
      .catch((err) => {
        process.stderr.write(`[magpie-swarm] unexpected worker loop error (${key}): ${err?.stack || err}\n`);
      })
      .finally(() => {
        if (this.runningTurns.get(key) === promise) {
          this.runningTurns.delete(key);
        }
        if (this.activeControllers.get(key) === controller) {
          this.activeControllers.delete(key);
        }
      });

    this.runningTurns.set(key, promise);
  }

  _wakeWorkerWithUnread(swarm, member) {
    const r = roleOf(member.name, member);
    const allUnread = swarm.board.filter((p) => p.seq > (member.last_read_seq || 0));
    if (allUnread.length === 0) return;

    let relevant = allUnread;
    if (r !== 'narrator') {
      const { visible } = memberView(member.name, r, member.channels, swarm.board, swarm.channels || []);
      relevant = swarm.board.filter((p, idx) => p.seq > (member.last_read_seq || 0) && visible[idx] && !controlOf(p));
    } else {
      relevant = allUnread.filter((p) => !controlOf(p));
    }

    member.last_read_seq = allUnread[allUnread.length - 1].seq;
    member.pending_wake = false;
    if (relevant.length === 0) {
      this._saveMembers(swarm, { dirtyMembers: [member.name] });
      return;
    }

    const messages = this._loadWorkerMessages(swarm.id, member.name);
    if (messages.length === 0) {
      messages.push({ role: 'system', content: this._buildWorkerSystemPrompt(swarm, member) });
    }
    appendUserMessage(messages, `New board messages:\n\n${formatBoardPostsForPrompt(relevant)}`);
    this._saveWorkerMessages(swarm.id, member.name, messages);
    this._scheduleWorkerTurn(swarm, member, messages);
  }

  readOverview(swarmId) {
    const swarm = this._loadSwarm(swarmId);
    const viewFile = this._viewFile(swarm.id);
    const prefsFile = this._prefsFile(swarm.id);
    const prefs = fs.existsSync(prefsFile) ? fs.readFileSync(prefsFile, 'utf8') : '';
    if (!fs.existsSync(viewFile)) {
      return { exists: false, json: null, mtime: null, error: null, prefs };
    }
    try {
      const stat = fs.statSync(viewFile);
      if (stat.size > VIEW_MAX_BYTES) {
        return { exists: true, json: null, mtime: stat.mtime.toISOString(), error: 'view.json exceeds 64 KB limit', prefs };
      }
      const parsed = JSON.parse(fs.readFileSync(viewFile, 'utf8'));
      return { exists: true, json: parsed, mtime: stat.mtime.toISOString(), error: null, prefs };
    } catch (err) {
      return { exists: true, json: null, mtime: null, error: err.message, prefs };
    }
  }

  _writeOverviewFiles(swarm, { view_json, prefs_md } = {}) {
    const dir = this._swarmDir(swarm.id);
    fs.mkdirSync(dir, { recursive: true });
    const result = {};
    if (view_json !== undefined) {
      const serialized = JSON.stringify(view_json, null, 2);
      if (Buffer.byteLength(serialized, 'utf8') > VIEW_MAX_BYTES) {
        throw new Error(`view.json exceeds ${VIEW_MAX_BYTES} byte limit`);
      }
      const viewPath = this._viewFile(swarm.id);
      this._writeFileAtomic(viewPath, serialized);
      result.view_bytes = Buffer.byteLength(serialized, 'utf8');
      this.emit(`swarm:${swarm.id}`, { type: 'overview', as_of_seq: view_json?.as_of_seq || null });
    }
    if (prefs_md !== undefined) {
      const prefsPath = this._prefsFile(swarm.id);
      this._writeFileAtomic(prefsPath, String(prefs_md));
      result.prefs_saved = true;
    }
    return result;
  }

  async _runWorkerTurn(swarm, member, messages, controller = new AbortController()) {
    const key = `${swarm.id}:${member.name}`;
    this.activeControllers.set(key, controller);
    const memberRole = roleOf(member.name, member);
    const isNarrator = memberRole === 'narrator';

    const defaultChannel =
      Array.isArray(member.channels) && member.channels.length > 0 && member.channels[0] !== ALL
        ? member.channels[0]
        : MAIN;

    const toolkit = createWorkerToolkit({
      workspacePath: member.workspace_path,
      mode: member.mode,
      role: memberRole,
      boardApi: {
        post: (text, ch) => {
          const postRes = this.postMessage({
            swarm_id: swarm.id,
            text,
            from: member.name,
            channel: ch || defaultChannel,
          });
          return { seq: postRes.seq, channel: postRes.channel, woken: postRes.woken };
        },
        read: ({ since = 0, channel, status = false } = {}) =>
          this.readBoard({
            swarm_id: swarm.id,
            since,
            channel: isNarrator ? channel || '*' : channel,
            member: member.name,
            status,
          }),
      },
      overviewApi: isNarrator
        ? {
            write: (payload) => this._writeOverviewFiles(swarm, payload),
            read: () => this.readOverview(swarm.id),
          }
        : null,
      helperApi: !isNarrator
        ? {
            add: (args) =>
              this.addWorker({
                swarm_id: swarm.id,
                name: args.name,
                brief: args.brief,
                model: args.model || member.model,
                reasoning_effort: member.reasoning_effort || undefined,
                mode: member.mode,
                workspace: args.workspace || 'inherit',
                channels: Array.isArray(args.channels) ? args.channels : member.channels,
                added_by: member.name,
              }),
            kill: (args) => {
              const targetName = String(args?.name || '').trim().toLowerCase();
              const targetMember = swarm.members[targetName];
              if (!targetMember || targetMember.added_by !== member.name) {
                throw new Error(`Worker "${member.name}" can only kill helpers it added`);
              }
              return this.killWorker({ swarm_id: swarm.id, name: targetName });
            },
          }
        : null,
    });

    let postedBoardThisTurn = false;
    const maxSteps = member.max_steps || DEFAULT_MAX_STEPS;

    try {
      let finalReply = '';
      for (let step = 0; step < maxSteps; step++) {
        if (controller.signal.aborted || this._isMemberKilledOnDisk(swarm.id, member.name)) {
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

        if (controller.signal.aborted || this._isMemberKilledOnDisk(swarm.id, member.name)) {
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
        this._saveMembers(swarm, { dirtyMembers: [member.name] });

        if (!Array.isArray(msg.tool_calls) || msg.tool_calls.length === 0) {
          finalReply = typeof msg.content === 'string' ? msg.content.trim() : '';
          break;
        }

        for (const call of msg.tool_calls) {
          if (controller.signal.aborted || this._isMemberKilledOnDisk(swarm.id, member.name)) return;
          const fnName = call?.function?.name;
          member.activity = fnName;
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
        if (controller.signal.aborted || this._isMemberKilledOnDisk(swarm.id, member.name)) return;
        this._saveWorkerMessages(swarm.id, member.name, messages);
        this._saveMembers(swarm, { dirtyMembers: [member.name] });

        if (step === maxSteps - 1) {
          finalReply = '[max_steps reached without final summary]';
        }
      }

      if (!controller.signal.aborted && !this._isMemberKilledOnDisk(swarm.id, member.name)) {
        try {
          const routeInfo = await this.client.getRoute(member.session_id, AbortSignal.timeout(4000));
          if (routeInfo && routeInfo.route) {
            member.route = routeInfo.route;
          }
        } catch {
          // Non-fatal
        }
      }

      if (controller.signal.aborted || this._isMemberKilledOnDisk(swarm.id, member.name)) {
        this.runningTurns.delete(key);
        if (this.activeControllers.get(key) === controller) {
          this.activeControllers.delete(key);
        }
        return;
      }

      this.runningTurns.delete(key);
      if (this.activeControllers.get(key) === controller) {
        this.activeControllers.delete(key);
      }

      member.state = 'waiting';
      member.activity = null;
      member.updated_at = nowIso();
      this._saveMembers(swarm, { dirtyMembers: [member.name] });

      // Narrator never posts to the board
      if (!isNarrator && finalReply && !postedBoardThisTurn && swarm.board.length < swarm.max_board_posts) {
        const replyTarget = member.added_by && member.added_by !== 'coordinator' ? `@${member.added_by}` : '@coordinator';
        this.postMessage({
          swarm_id: swarm.id,
          text: `${replyTarget} ${finalReply}`,
          from: member.name,
          channel: defaultChannel,
        });
      }

      if (member.pending_wake && swarm.board.length < swarm.max_board_posts) {
        this._wakeWorkerWithUnread(swarm, member);
      }

      this.emit(`swarm:${swarm.id}`, { type: 'worker_state', name: member.name, state: 'waiting' });
    } catch (err) {
      if (controller.signal.aborted || member.state === 'killed') {
        return;
      }
      this.runningTurns.delete(key);
      if (this.activeControllers.get(key) === controller) {
        this.activeControllers.delete(key);
      }
      member.state = 'error';
      member.activity = null;
      member.last_error = err?.message || String(err);
      member.is_quota_error = Boolean(err?.isQuotaError);
      member.updated_at = nowIso();
      this._saveMembers(swarm, { dirtyMembers: [member.name] });

      if (!isNarrator && swarm.board.length < swarm.max_board_posts) {
        const tag = member.is_quota_error ? '[quota_error]' : '[error]';
        this._appendBoardPost(swarm, member.name, `@coordinator ${tag} ${member.last_error}`, {
          channel: defaultChannel,
        });
      }
      this.emit(`swarm:${swarm.id}`, {
        type: 'worker_state',
        name: member.name,
        state: 'error',
        error: member.last_error,
      });
    }
  }

  _startMonitorLoop(swarm, member) {
    const mKey = `${swarm.id}:${member.name}`;
    if (this.monitorTimers.has(mKey)) {
      clearInterval(this.monitorTimers.get(mKey));
    }
    if (!this.monitorStates.has(mKey)) {
      this.monitorStates.set(mKey, {
        dormant: false,
        idleTicks: 0,
        lastHead: swarm.board.length,
        alertCounts: {},
        lastAlertKey: '',
        rePinged: {},
      });
    }
    const timer = setInterval(() => {
      try {
        this._runMonitorTick(swarm.id, member.name);
      } catch (err) {
        process.stderr.write(`[magpie-swarm] monitor tick error (${mKey}): ${err?.message || err}\n`);
      }
    }, this.monitorIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.monitorTimers.set(mKey, timer);
  }

  _stopMonitorLoop(swarmId, memberName) {
    const mKey = `${swarmId}:${memberName}`;
    const timer = this.monitorTimers.get(mKey);
    if (timer) {
      clearInterval(timer);
      this.monitorTimers.delete(mKey);
    }
  }

  /**
   * Deterministic stall-detection tick mirroring `swarm_monitor`.
   * Zero LLM token cost while healthy. Exposed publicly so tests can invoke or verify ticks.
   */
  _runMonitorTick(swarmId, monitorName) {
    const swarm = this._loadSwarm(swarmId);
    const monitor = swarm.members[monitorName];
    if (!monitor || monitor.state === 'killed') {
      this._stopMonitorLoop(swarmId, monitorName);
      return null;
    }
    const mKey = `${swarm.id}:${monitorName}`;
    const ms = this.monitorStates.get(mKey) || {
      dormant: false,
      idleTicks: 0,
      lastHead: swarm.board.length,
      alertCounts: {},
      lastAlertKey: '',
      rePinged: {},
    };
    this.monitorStates.set(mKey, ms);
    if (ms.dormant) return null;

    const allMembers = Object.values(swarm.members);
    const taskWorkers = allMembers.filter(
      (m) => m.state !== 'killed' && roleOf(m.name, m) !== 'coordinator' && !isRoleWorker(m.name, m),
    );
    const coord = swarm.members.coordinator;
    const coordDone = isMonitorDoneDormant(swarm);

    // Go dormant if [done] posted or no live task workers left
    if (coordDone || taskWorkers.length === 0) {
      ms.dormant = true;
      this._stopMonitorLoop(swarm.id, monitorName);
      return null;
    }

    // If anyone is working, reset idle ticks and wait
    if (taskWorkers.some((m) => m.state === 'working')) {
      ms.idleTicks = 0;
      ms.lastHead = swarm.board.length;
      return null;
    }

    if (swarm.board.length === ms.lastHead) {
      ms.idleTicks += 1;
    } else {
      ms.idleTicks = 0;
      ms.lastHead = swarm.board.length;
    }

    if (ms.idleTicks >= 5) {
      ms.dormant = true;
      this._stopMonitorLoop(swarm.id, monitorName);
      return null;
    }

    if (swarm.board.length >= swarm.max_board_posts) return null;

    let alertKey = '';
    let alertText = '';

    // 1. Check for errored/quota worker
    const errWorker = taskWorkers.find((m) => m.state === 'error');
    if (errWorker) {
      alertKey = `error:${errWorker.name}:${errWorker.updated_at}`;
      alertText = `@coordinator [stall] ${errWorker.name} stopped on ${errWorker.is_quota_error ? 'quota' : 'error'} (${errWorker.last_error || 'failed'}). Switch its model or re-assign.`;
    }

    // 2. Check for unanswered @mention to a waiting worker
    if (!alertText) {
      for (const w of taskWorkers) {
        if (w.state !== 'waiting') continue;
        let lastPostSeq = 0;
        for (let i = swarm.board.length - 1; i >= 0; i--) {
          if (swarm.board[i].agent === w.name) {
            lastPostSeq = swarm.board[i].seq;
            break;
          }
        }
        const pendingMention = [...swarm.board]
          .reverse()
          .find(
            (p) =>
              p.seq > lastPostSeq &&
              p.agent !== w.name &&
              !controlOf(p) &&
              mentions(p.text, w.name),
          );
        if (pendingMention) {
          if (!ms.rePinged[w.name] || ms.rePinged[w.name] < pendingMention.seq) {
            ms.rePinged[w.name] = pendingMention.seq;
            alertKey = `ping:${w.name}:${pendingMention.seq}`;
            alertText = `@${w.name} [stall] #${pendingMention.seq} is for you.`;
          } else {
            alertKey = `escalate:${w.name}:${pendingMention.seq}`;
            alertText = `@coordinator [stall] ${w.name} has not answered #${pendingMention.seq}; may need a model switch or reassignment.`;
          }
          break;
        }
      }
    }

    // 3. Check for unaddressed worker results after coordinator's last_read_seq
    if (!alertText && coord) {
      const coordRead = coord.last_read_seq || 0;
      const unaddressed = swarm.board.filter(
        (p) =>
          p.seq > coordRead &&
          p.agent !== 'coordinator' &&
          p.agent !== monitorName &&
          !controlOf(p) &&
          !mentions(p.text, 'coordinator'),
      );
      if (unaddressed.length > 0) {
        const seqs = unaddressed.slice(-3).map((p) => `#${p.seq}`).join(', ');
        alertKey = `unaddressed:${unaddressed[unaddressed.length - 1].seq}`;
        alertText = `@coordinator [stall] ${seqs} were posted without naming @coordinator; everyone is waiting.`;
      }
    }

    if (!alertText) return null;

    // Deduplicate: do not repeat same stall twice in a row unless idle ticks progressed, cap at 3 alerts
    const count = ms.alertCounts[alertKey] || 0;
    if (count >= 3 || (ms.lastAlertKey === alertKey && ms.idleTicks < 3)) {
      return null;
    }

    ms.lastAlertKey = alertKey;
    ms.alertCounts[alertKey] = count + 1;
    monitor.steps += 1;
    monitor.last_read_seq = swarm.board.length;
    monitor.updated_at = nowIso();
    this._saveMembers(swarm, { dirtyMembers: [monitor.name] });

    const posted = this.postMessage({
      swarm_id: swarm.id,
      text: alertText,
      from: monitorName,
      channel: MAIN,
    });
    return posted;
  }

  /**
   * Add one or more workers (or `narrator` / `monitor` / sharded `tasks` / `n`) and launch them.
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
    channels,
    avatar,
    added_by = 'coordinator',
  }) {
    const explicitAvatar = normalizeAvatarInput(avatar);
    const targetSwarmId = swarm_id ? String(swarm_id).trim() : 'default';
    let swarm;
    try {
      swarm = this._loadSwarm(targetSwarmId);
    } catch (err) {
      if (!swarm_id && /Swarm not found/.test(err.message)) {
        this.createSwarm({ swarm_id: 'default', title: 'Default Swarm', cwd });
        swarm = this._loadSwarm('default');
      } else {
        throw err;
      }
    }

    const baseName = String(name || '').trim().toLowerCase();
    if (!WORKER_NAME_RE.test(baseName) || baseName === 'all' || baseName === 'coordinator') {
      throw new Error(`Invalid worker name "${name}": must match ^[a-z0-9][a-z0-9_-]{0,23}$ and not be "all" or "coordinator"`);
    }
    if (!brief || !String(brief).trim()) {
      throw new Error('brief is required');
    }

    const effectiveRole = roleOf(baseName, { role });
    const isNarrator = effectiveRole === 'narrator';
    const isMonitor = effectiveRole === 'monitor';

    const presets = this.getPresets();
    const roleHint = effectiveRole !== 'worker' ? effectiveRole : baseName;
    const resolvedPreset = resolvePresetForRole(presets, roleHint);
    const effectiveModel = String(model || resolvedPreset.model || (isMonitor ? 'monitor-deterministic' : '')).trim();
    if (!effectiveModel) {
      throw new Error(
        `No model provided and no preset/default model configured for role "${roleHint}". Pick a model in the Magpie Swarm sidebar or pass model explicitly.`,
      );
    }

    const defaultMode = isNarrator || isMonitor ? 'readonly' : resolvedPreset.mode || 'readwrite';
    const effectiveMode = mode !== undefined && mode !== '' ? mode : defaultMode;
    const rawWorkspace = workspace !== undefined && workspace !== '' ? workspace : resolvedPreset.workspace || 'inherit';
    const effectiveWorkspace = normalizeWorkspaceMode(rawWorkspace);
    const effectiveEffort =
      reasoning_effort !== undefined ? reasoning_effort : resolvedPreset.reasoning_effort || undefined;

    if (effectiveMode !== 'readonly' && effectiveMode !== 'readwrite') {
      throw new Error(`Invalid mode "${effectiveMode}": must be "readonly" or "readwrite"`);
    }
    if (!['inherit', 'share', 'branch'].includes(effectiveWorkspace)) {
      throw new Error(`Invalid workspace "${workspace}": must be "inherit", "share", or "branch"`);
    }

    const isNative = !isMonitor && isNativeModel(effectiveModel);
    const nativeTier = isNative ? parseNativeModelTier(effectiveModel) : null;

    if (isNative && !this.nativeLauncher) {
      return {
        backend: 'antigravity_native',
        model: effectiveModel,
        native_tier: nativeTier,
        name: baseName,
        role: effectiveRole,
        mode: effectiveMode,
        workspace: effectiveWorkspace,
        brief: String(brief).trim(),
        action_required: `Delegate this worker to Antigravity built-in invoke_subagent (Model: "${nativeTier}") or native /swarm instead of the Magpie HTTP gateway.`,
      };
    }

    if (!isNative && !isMonitor) {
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

    // Validate requested channels
    let memberChannels = null;
    if (isNarrator || isMonitor) {
      memberChannels = [ALL];
    } else if (Array.isArray(channels) && channels.length > 0) {
      memberChannels = channels.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean);
      for (const ch of memberChannels) {
        if (ch === MAIN || ch === ALL) continue;
        const found = (swarm.channels || []).find((c) => c.name === ch);
        if (!found) throw new Error(`Unknown channel #${ch}; create it first with magpie_swarm_channel`);
        if (found.archived) throw new Error(`Channel #${ch} is archived`);
      }
    } else {
      memberChannels = [];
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
        const existingState = swarm.members[spec.workerName].state;
        if (existingState === 'killed') {
          throw new Error(`Member name "${spec.workerName}" was killed and cannot be reused (add ${spec.workerName}-2 instead)`);
        }
        throw new Error(`Worker already exists in swarm ${swarm.id}: ${spec.workerName}`);
      }
    }

    const briefChannel =
      !isNarrator && !isMonitor && memberChannels.length > 0 && memberChannels[0] !== ALL
        ? memberChannels[0]
        : MAIN;

    const spawned = [];
    for (const spec of specs) {
      let workerWorkspacePath = baseCwd;
      let branchName = null;

      if (effectiveWorkspace === 'share') {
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
          throw new Error(`Failed to create git worktree (share) at ${baseCwd}: ${detail}`);
        }
        workerWorkspacePath = worktreeDir;
      } else if (effectiveWorkspace === 'branch') {
        const cloneDir = path.join(this._swarmDir(swarm.id), 'clones', spec.workerName);
        fs.mkdirSync(path.dirname(cloneDir), { recursive: true });
        branchName = `magpie-swarm-${swarm.id}-${spec.workerName}-${crypto.randomBytes(2).toString('hex')}`;
        try {
          execFileSync('git', ['clone', '--local', '--no-hardlinks', baseCwd, cloneDir], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
          execFileSync('git', ['checkout', '-b', branchName], {
            cwd: cloneDir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (gitErr) {
          const detail = gitErr?.stderr || gitErr?.message || String(gitErr);
          throw new Error(`Failed to create isolated git clone (branch) from ${baseCwd}: ${detail}`);
        }
        workerWorkspacePath = cloneDir;
      }

      const member = {
        name: spec.workerName,
        group_prefix: spec.groupPrefix,
        added_by: String(added_by || 'coordinator'),
        backend: isMonitor ? 'monitor' : isNative ? 'antigravity' : 'magpie',
        conversation_id: null,
        model: effectiveModel,
        reasoning_effort: effectiveEffort ? String(effectiveEffort).trim() : null,
        role: effectiveRole,
        avatar: explicitAvatar,
        mode: effectiveMode,
        workspace_mode: effectiveWorkspace,
        workspace_path: workerWorkspacePath,
        branch_name: branchName,
        channels: memberChannels,
        state: 'waiting',
        killed: false,
        activity: null,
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
      const post = this._appendBoardPost(swarm, member.added_by, `@${member.name} ${spec.workerBrief}`, {
        channel: briefChannel,
      });

      if (isMonitor) {
        member.last_read_seq = post.seq;
        this._saveMembers(swarm, { dirtyMembers: [member.name] });
        this._startMonitorLoop(swarm, member);
      } else if (isNative && this.nativeLauncher) {
        member.last_read_seq = post.seq;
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
          this._saveMembers(swarm, { dirtyMembers: [member.name] });
          this._appendBoardPost(
            swarm,
            member.name,
            `[antigravity_native] Started native conversation (${nativeTier})${member.conversation_id ? `: ${member.conversation_id}` : ''}`,
            { channel: briefChannel },
          );
        } catch (launchErr) {
          member.state = 'error';
          member.last_error = launchErr?.message || String(launchErr);
          member.updated_at = nowIso();
          this._saveMembers(swarm, { dirtyMembers: [member.name] });
          this._appendBoardPost(swarm, member.name, `@coordinator [error] ${member.last_error}`, {
            channel: briefChannel,
          });
        }
      } else if (isNarrator) {
        // Narrator starts from seq 0 to summarize any prior board posts
        const priorPosts = swarm.board.filter((p) => !controlOf(p));
        member.last_read_seq = swarm.board.length;
        const sysPrompt = this._buildWorkerSystemPrompt(swarm, member);
        const initialMessages = [
          { role: 'system', content: sysPrompt },
          {
            role: 'user',
            content:
              priorPosts.length > 0
                ? `Initial swarm board posts (up to #${swarm.board.length}):\n\n${formatBoardPostsForPrompt(priorPosts)}`
                : `Swarm started. Initial brief (#${post.seq}):\n${spec.workerBrief}`,
          },
        ];
        this._saveWorkerMessages(swarm.id, member.name, initialMessages);
        this._saveMembers(swarm, { dirtyMembers: [member.name] });
        this._scheduleWorkerTurn(swarm, member, initialMessages);
      } else {
        member.last_read_seq = post.seq;
        const sysPrompt = this._buildWorkerSystemPrompt(swarm, member);
        let initialMessages;
        if (forkMessages && forkMessages.length > 0) {
          const cloned = JSON.parse(JSON.stringify(forkMessages));
          if (cloned[0]?.role === 'system') {
            cloned[0].content = sysPrompt;
          } else {
            cloned.unshift({ role: 'system', content: sysPrompt });
          }
          appendUserMessage(cloned, `New assignment (#${post.seq}):\n${spec.workerBrief}`);
          initialMessages = cloned;
        } else {
          initialMessages = [
            { role: 'system', content: sysPrompt },
            { role: 'user', content: `Assignment (#${post.seq}):\n${spec.workerBrief}` },
          ];
        }

        this._saveWorkerMessages(swarm.id, member.name, initialMessages);
        this._saveMembers(swarm, { dirtyMembers: [member.name] });
        this._scheduleWorkerTurn(swarm, member, initialMessages);
      }

      spawned.push({
        name: member.name,
        role: member.role,
        avatar: resolveAvatar(member),
        backend: member.backend,
        conversation_id: member.conversation_id,
        model: member.model,
        mode: member.mode,
        workspace_mode: member.workspace_mode,
        workspace_path: member.workspace_path,
        branch_name: member.branch_name,
        channels: member.channels,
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
   * Post a message on the swarm board (optionally in a channel) and wake mentioned workers.
   */
  postMessage({ swarm_id, text, from = 'coordinator', channel = MAIN }) {
    const swarm = this._loadSwarm(swarm_id);
    const body = String(text || '').trim();
    if (!body) throw new Error('text is required');
    const targetCh = String(channel || MAIN).trim().toLowerCase() || MAIN;
    if (targetCh !== MAIN) {
      const found = (swarm.channels || []).find((c) => c.name === targetCh);
      if (!found) throw new Error(`Unknown channel #${targetCh}`);
      if (found.archived) throw new Error(`Cannot post to archived channel #${targetCh}`);
    }

    const post = this._appendBoardPost(swarm, String(from || 'coordinator'), body, { channel: targetCh });
    const woken = this._routeMentions(swarm, post);
    return {
      swarm_id: swarm.id,
      seq: post.seq,
      channel: targetCh,
      woken,
    };
  }

  /**
   * Read board messages after `since` (with optional channel filtering and status table).
   */
  readBoard({ swarm_id, since = 0, limit = 100, channel, member, status = false } = {}) {
    const swarm = this._loadSwarm(swarm_id);
    const minSeq = Number.parseInt(since ?? 0, 10) || 0;
    const maxItems = Math.max(1, Math.min(500, Number.parseInt(limit ?? 100, 10) || 100));

    if (member && swarm.members[member]) {
      swarm.members[member].last_read_seq = Math.max(swarm.members[member].last_read_seq || 0, swarm.board.length);
      this._saveMembers(swarm, { dirtyMembers: [member] });
    }

    const chFilter = channel ? String(channel).trim().toLowerCase() : '';
    let filtered = swarm.board.filter((p) => p.seq > minSeq);
    if (chFilter && chFilter !== '*') {
      filtered = filtered.filter((p) => channelOf(p) === chFilter);
    }
    const sliced = filtered.slice(0, maxItems);
    const res = {
      swarm_id: swarm.id,
      head: swarm.board.length,
      truncated: filtered.length > sliced.length,
      posts: sliced,
    };

    if (status) {
      const postMeta = new Map();
      for (const p of swarm.board) {
        if (!controlOf(p)) {
          postMeta.set(p.agent, { seq: p.seq, time: p.time });
        }
      }
      res.members_table = Object.values(swarm.members)
        .filter((m) => m.state !== 'killed')
        .map((m) => ({
          name: m.name,
          role: roleOf(m.name, m),
          state: m.state,
          read_seq: m.last_read_seq || 0,
          last_post_seq: postMeta.get(m.name)?.seq || null,
          last_post_time: postMeta.get(m.name)?.time || null,
          channels: m.channels || [],
        }));
    }

    return res;
  }

  /**
   * Return rich status of the swarm and all its members (ordered like native swarm_board).
   */
  getStatus({ swarm_id }) {
    const swarm = this._loadSwarm(swarm_id);
    const postStats = new Map();
    for (const p of swarm.board) {
      if (controlOf(p)) continue;
      const cur = postStats.get(p.agent) || { count: 0, lastSeq: 0, lastTime: null };
      cur.count += 1;
      cur.lastSeq = p.seq;
      cur.lastTime = p.time;
      postStats.set(p.agent, cur);
    }

    const stateOrder = { working: 0, waiting: 1, error: 2, killed: 3 };
    const members = Object.values(swarm.members)
      .map((m) => {
        const r = roleOf(m.name, m);
        const stats = postStats.get(m.name) || { count: 0, lastSeq: 0, lastTime: null };
        const { unread } = memberView(m.name, r, m.channels, swarm.board, swarm.channels || []);
        const unreadCount = swarm.board.filter((p, i) => p.seq > (m.last_read_seq || 0) && unread[i]).length;
        return {
          name: m.name,
          role: r,
          avatar: resolveAvatar({ ...m, role: r }),
          state_avatar: resolveStateAvatar(m),
          added_by: m.added_by || 'coordinator',
          backend: m.backend || 'magpie',
          conversation_id: m.conversation_id || null,
          model: m.model,
          reasoning_effort: m.reasoning_effort || null,
          mode: m.mode,
          workspace_mode: m.workspace_mode,
          workspace_path: m.workspace_path,
          branch_name: m.branch_name || null,
          channels: Array.isArray(m.channels) ? m.channels : [],
          state: m.state,
          killed: m.state === 'killed' || Boolean(m.killed),
          activity: m.activity || null,
          steps: m.steps || 0,
          tool_calls: m.tool_calls || 0,
          posts_count: stats.count,
          last_post_seq: stats.lastSeq,
          last_post_time: stats.lastTime,
          unread: unreadCount,
          last_read_seq: m.last_read_seq || 0,
          pending_wake: Boolean(m.pending_wake),
          last_error: m.last_error || null,
          is_quota_error: Boolean(m.is_quota_error),
          route: m.route || null,
          usage: m.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          updated_at: m.updated_at,
        };
      })
      .sort((a, b) => {
        if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
        if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
        const sa = stateOrder[a.state] ?? 9;
        const sb = stateOrder[b.state] ?? 9;
        if (sa !== sb) return sa - sb;
        return a.name.localeCompare(b.name);
      });

    const nonCoord = members.filter((m) => m.role !== 'coordinator');
    const workingCount = nonCoord.filter((m) => m.state === 'working').length;
    return {
      swarm_id: swarm.id,
      title: swarm.title,
      cwd: swarm.cwd,
      head: swarm.board.length,
      channels: swarm.channels || [],
      all_idle: nonCoord.length > 0 && workingCount === 0,
      working_count: workingCount,
      members,
    };
  }

  /**
   * Build the full Sidecar UI snapshot (overview, system alerts, @mention edges, status, board).
   */
  getSnapshot(swarmId, { since = 0 } = {}) {
    const status = this.getStatus({ swarm_id: swarmId });
    const board = this.readBoard({ swarm_id: swarmId, since, limit: 300 });
    const overview = this.readOverview(swarmId);
    const swarm = this._loadSwarm(swarmId);

    const narrators = status.members.filter((m) => m.role === 'narrator');
    const liveNarrator = [...narrators].reverse().find((m) => !m.killed) || narrators[narrators.length - 1] || null;
    let narratorState = 'absent';
    if (liveNarrator) {
      if (liveNarrator.killed) narratorState = 'stopped';
      else if (liveNarrator.state === 'error') narratorState = liveNarrator.is_quota_error ? 'paused: quota' : 'paused: error';
      else if (liveNarrator.state === 'working') narratorState = 'updating';
      else narratorState = 'watching';
    }

    const nowMs = Date.now();
    const systemAttention = [];
    for (const m of status.members) {
      if (m.killed || m.role === 'coordinator') continue;
      if (m.state === 'error') {
        systemAttention.push({
          id: `sys-${m.name}-err`,
          kind: m.is_quota_error ? 'quota' : 'error',
          member: m.name,
          text: m.last_error || 'Worker failed',
        });
      } else if (m.state === 'working' && m.updated_at) {
        const age = nowMs - new Date(m.updated_at).getTime();
        if (age > STUCK_MS) {
          systemAttention.push({
            id: `sys-${m.name}-stuck`,
            kind: 'stuck',
            member: m.name,
            text: `${m.name} has been working without updates for over 10m`,
          });
        }
      }
    }

    // Compute @mention edges for Graph tab
    const rosterNames = status.members.map((m) => m.name);
    const edgeMap = new Map();
    for (const p of swarm.board) {
      if (controlOf(p)) continue;
      const { mentions: direct, all } = mentionsOf(p.text, rosterNames);
      for (const target of direct) {
        if (target === p.agent) continue;
        const k = `${p.agent}->${target}:direct`;
        const cur = edgeMap.get(k) || { from: p.agent, to: target, count: 0, viaAll: false };
        cur.count += 1;
        edgeMap.set(k, cur);
      }
      if (all) {
        for (const target of rosterNames) {
          if (target === p.agent) continue;
          const k = `${p.agent}->${target}:all`;
          const cur = edgeMap.get(k) || { from: p.agent, to: target, count: 0, viaAll: true };
          cur.count += 1;
          edgeMap.set(k, cur);
        }
      }
    }

    return {
      status,
      board,
      channels: status.channels,
      narrator: liveNarrator ? { ...liveNarrator, narratorState } : null,
      narratorState,
      overview,
      system_attention: systemAttention,
      edges: [...edgeMap.values()],
    };
  }

  /**
   * Read raw `members.json`, `board.jsonl`, and `view.json` strings from disk.
   */
  readRawFiles(swarmId) {
    this._loadSwarm(swarmId);
    const membersFile = this._membersFile(swarmId);
    const boardFile = this._boardFile(swarmId);
    const viewFile = this._viewFile(swarmId);
    return {
      members: fs.existsSync(membersFile) ? fs.readFileSync(membersFile, 'utf8') : '',
      board: fs.existsSync(boardFile) ? fs.readFileSync(boardFile, 'utf8') : '',
      view: fs.existsSync(viewFile) ? fs.readFileSync(viewFile, 'utf8') : '',
    };
  }

  /**
   * Event-driven wait for new board posts, coordinator mentions, or all workers becoming idle.
   */
  waitForActivity({ swarm_id, since = 0, wait_for = 'any_post', mentions_only, timeout_seconds = 60 }) {
    const swarm = this._loadSwarm(swarm_id);
    const minSeq = Number.parseInt(since ?? 0, 10) || 0;
    const timeoutMs = Math.max(100, Math.min(300000, (Number(timeout_seconds) || 60) * 1000));
    const requireMention =
      wait_for === 'mention_coordinator' || (wait_for === 'any_post' && mentions_only === true);

    const isSatisfied = () => {
      const newPosts = swarm.board.filter((p) => p.seq > minSeq && !controlOf(p));
      if (requireMention) {
        return newPosts.some((p) => {
          if (p.agent === 'coordinator') return false;
          return mentions(p.text, 'coordinator');
        });
      }
      if (wait_for === 'any_post') {
        return newPosts.length > 0;
      }
      if (wait_for === 'idle') {
        const list = Object.values(swarm.members).filter((m) => roleOf(m.name, m) !== 'coordinator');
        return list.length > 0 && list.every((m) => m.state !== 'working');
      }
      throw new Error(`Invalid wait_for "${wait_for}": expected "any_post", "mention_coordinator", or "idle"`);
    };

    const snapshot = (timedOut) => {
      const newPosts = swarm.board.filter((p) => p.seq > minSeq);
      if (swarm.members.coordinator && swarm.board.length > (swarm.members.coordinator.last_read_seq || 0)) {
        swarm.members.coordinator.last_read_seq = swarm.board.length;
        this._saveMembers(swarm, { dirtyMembers: ['coordinator'] });
      }
      return {
        swarm_id: swarm.id,
        timed_out: timedOut,
        head: swarm.board.length,
        new_posts: newPosts,
        status: this.getStatus({ swarm_id: swarm.id }),
      };
    };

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
    const freshSwarm = this._loadSwarm(swarm_id);
    const freshMember = freshSwarm.members[workerName];
    if (!freshMember) {
      throw new Error(`Worker not found: ${name}`);
    }
    if (freshMember.state === 'killed' || freshMember.killed) {
      throw new Error(`Cannot change model of killed worker: ${name}`);
    }
    if (freshMember.state === 'working') {
      throw new Error(`Worker "${name}" is currently working; wait until idle or error before switching model`);
    }

    const previousModel = freshMember.model;
    const wasError = freshMember.state === 'error';

    freshMember.model = String(model).trim();
    if (reasoning_effort !== undefined) {
      freshMember.reasoning_effort = reasoning_effort ? String(reasoning_effort).trim() : null;
    }
    freshMember.last_error = null;
    freshMember.is_quota_error = false;
    freshMember.updated_at = nowIso();
    this._saveMembers(freshSwarm, { dirtyMembers: [freshMember.name] });

    let resumed = false;
    if (resume && (wasError || freshMember.pending_wake)) {
      const messages = this._loadWorkerMessages(freshSwarm.id, freshMember.name);
      if (wasError && messages.length > 0) {
        const r = roleOf(freshMember.name, freshMember);
        const allUnread = freshSwarm.board.filter((p) => p.seq > (freshMember.last_read_seq || 0));
        if (allUnread.length > 0) {
          let relevantUnread;
          if (r !== 'narrator') {
            const { visible } = memberView(freshMember.name, r, freshMember.channels, freshSwarm.board, freshSwarm.channels || []);
            relevantUnread = freshSwarm.board.filter((p, idx) => p.seq > (freshMember.last_read_seq || 0) && visible[idx] && !controlOf(p));
          } else {
            relevantUnread = allUnread.filter((p) => !controlOf(p));
          }
          if (relevantUnread.length > 0) {
            appendUserMessage(
              messages,
              `Board updates while paused:\n\n${formatBoardPostsForPrompt(relevantUnread, { maxPerPostChars: 1200, maxTotalChars: 4000 })}`,
            );
          }
          freshMember.last_read_seq = allUnread[allUnread.length - 1].seq;
        }
        freshMember.pending_wake = false;
        this._saveWorkerMessages(freshSwarm.id, freshMember.name, messages);
        this._scheduleWorkerTurn(freshSwarm, freshMember, messages);
        resumed = true;
      } else if (freshMember.pending_wake) {
        this._wakeWorkerWithUnread(freshSwarm, freshMember);
        resumed = true;
      }
    }

    return {
      swarm_id: freshSwarm.id,
      name: freshMember.name,
      previous_model: previousModel,
      model: freshMember.model,
      reasoning_effort: freshMember.reasoning_effort,
      resumed,
    };
  }

  /**
   * Kill a worker (or a whole `<name>-1..k` group) permanently and optionally remove its workspace copy.
   */
  killWorker({ swarm_id, name, cleanup_worktree = false }) {
    const swarm = this._loadSwarm(swarm_id);
    const target = String(name || '').trim().toLowerCase();
    if (target === 'coordinator') {
      throw new Error('Cannot kill coordinator');
    }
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
      this._stopMonitorLoop(swarm.id, member.name);
      member.state = 'killed';
      member.killed = true;
      member.activity = null;
      member.pending_wake = false;
      member.updated_at = nowIso();

      let worktreeRemoved = false;
      if (cleanup_worktree && fs.existsSync(member.workspace_path)) {
        if (member.workspace_mode === 'share' || member.workspace_mode === 'worktree') {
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
        } else if (member.workspace_mode === 'branch') {
          try {
            fs.rmSync(member.workspace_path, { recursive: true, force: true });
            worktreeRemoved = true;
          } catch (err) {
            process.stderr.write(`[magpie-swarm] clone cleanup warning for ${member.name}: ${err.message}\n`);
          }
        }
      }
      killed.push({ name: member.name, worktree_removed: worktreeRemoved });
    }

    this._saveMembers(swarm, { dirtyMembers: targets.map((t) => t.name), allowKill: true });
    this.emit(`swarm:${swarm.id}`, { type: 'worker_state', name: target, state: 'killed' });
    return { swarm_id: swarm.id, killed };
  }

  /**
   * Run a one-shot standalone subagent on a chosen Magpie gateway model (or native Gemini fallback).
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
   * Abort all in-flight worker turns and clear all monitor timers cleanly.
   */
  shutdown() {
    for (const controller of this.activeControllers.values()) {
      controller.abort(new Error('Server shutting down'));
    }
    this.activeControllers.clear();
    for (const timer of this.monitorTimers.values()) {
      clearInterval(timer);
    }
    this.monitorTimers.clear();
  }
}
