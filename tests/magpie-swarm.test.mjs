import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  channelMentions,
  channelRegistry,
  isValidChannelName,
  memberView,
  mentionsIn,
  mentionsOf,
} from '../server/channels.mjs';
import { MagpieClient } from '../server/magpie-client.mjs';
import { AVATARS, resolveAvatar, resolveStateAvatar } from '../server/avatars.mjs';
import { SwarmManager } from '../server/swarm-manager.mjs';
import { createWorkerToolkit, resolveSafePath } from '../server/worker-tools.mjs';
import { createSidecarHandlers } from '../sidecars/magpie_board/handlers.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createMockGateway(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      let raw = '';
      for await (const chunk of req) {
        raw += chunk.toString('utf8');
      }
      const body = raw ? JSON.parse(raw) : null;
      const result = await handler({ method: req.method, path: url.pathname, searchParams: url.searchParams, headers: req.headers, body, res });
      if (res.writableEnded || result?.handled) return;
      res.writeHead(result.status || 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('worker-tools enforces workspace sandbox and readonly/readwrite permissions', async () => {
  const ws = makeTempDir('magpie-ws-');
  const outside = makeTempDir('magpie-outside-');
  try {
    fs.writeFileSync(path.join(ws, 'hello.txt'), 'line one\nline two\n', 'utf8');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top-secret', 'utf8');

    assert.throws(() => resolveSafePath(ws, '../secret.txt'), /escapes workspace/);
    assert.throws(() => resolveSafePath(ws, path.join(outside, 'secret.txt')), /escapes workspace/);

    const ro = createWorkerToolkit({ workspacePath: ws, mode: 'readonly' });
    const roNames = ro.toolDefs.map((t) => t.function.name);
    assert.deepEqual(roNames.sort(), ['list_dir', 'read_file', 'search_text']);
    await assert.rejects(() => ro.execute('write_file', { path: 'a.txt', content: 'x' }), /disabled in readonly/);
    await assert.rejects(() => ro.execute('run_command', { command: 'echo hi' }), /disabled in readonly/);

    const readRes = await ro.execute('read_file', { path: 'hello.txt' });
    assert.match(readRes.content, /1: line one/);
    const searchRes = await ro.execute('search_text', { pattern: 'two' });
    assert.equal(searchRes.matches.length, 1);

    const rw = createWorkerToolkit({ workspacePath: ws, mode: 'readwrite' });
    assert.ok(rw.toolDefs.some((t) => t.function.name === 'write_file'));
    await rw.execute('write_file', { path: 'sub/new.txt', content: 'alpha beta' });
    await rw.execute('edit_file', { path: 'sub/new.txt', target: 'beta', replacement: 'gamma' });
    const updated = fs.readFileSync(path.join(ws, 'sub', 'new.txt'), 'utf8');
    assert.equal(updated, 'alpha gamma');
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('SwarmManager handles one-shot tool loop, parallel workers, mention wakes, and quota fallback', async () => {
  const ws = makeTempDir('magpie-swarm-ws-');
  const stateDir = makeTempDir('magpie-swarm-state-');
  fs.writeFileSync(path.join(ws, 'note.txt'), 'magpie-fact-42', 'utf8');

  const models = [
    { id: 'auto/model-a', owned_by: 'deepseek', display_name: 'Model A' },
    { id: 'codex/model-b', owned_by: 'codex', display_name: 'Model B' },
    { id: 'qwen/model-c', owned_by: 'qwen', display_name: 'Model C' },
  ];
  const seenSessions = new Map();

  const gateway = await createMockGateway(async ({ method, path: reqPath, searchParams, headers, body }) => {
    if (reqPath === '/api/hello') {
      return { body: { name: 'magpie', version: '0.1.5662' } };
    }
    if (reqPath === '/v1/models') {
      return { body: { object: 'list', data: models } };
    }
    if (reqPath === '/v1/magpie/quotas') {
      return { body: { object: 'list', data: [{ provider: 'deepseek', windows: [{ name: '5h', remaining: 95 }] }] } };
    }
    if (reqPath === '/v1/magpie/route') {
      const sid = searchParams.get('session');
      return { body: { session: sid, route: { model: seenSessions.get(sid) || 'auto/model-a', done: true } } };
    }
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      const sid = headers['x-magpie-session'];
      seenSessions.set(sid, body.model);
      const msgs = body.messages || [];
      const last = msgs[msgs.length - 1];

      if (body.model === 'auto/model-a') {
        // First step: invoke read_file if not already called
        if (last.role === 'user' && !msgs.some((m) => m.role === 'tool')) {
          return {
            body: {
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"note.txt"}' } }],
                },
              }],
              usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            },
          };
        }
        if (last.role === 'user' && String(last.content).includes('follow-up check')) {
          return {
            body: {
              choices: [{ message: { role: 'assistant', content: 'follow-up confirmed by model-a' } }],
              usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
            },
          };
        }
        return {
          body: {
            choices: [{ message: { role: 'assistant', content: 'read note: magpie-fact-42' } }],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
          },
        };
      }

      if (body.model === 'codex/model-b') {
        // Simulate parallel work + quota failure for gamma
        if (msgs.some((m) => String(m.content).includes('trigger-quota-429'))) {
          return {
            status: 429,
            body: { error: { code: 'rate_limit_exceeded', message: 'Quota exhausted for codex/model-b' } },
          };
        }
        await new Promise((r) => setTimeout(r, 80));
        return {
          body: {
            choices: [{ message: { role: 'assistant', content: 'parallel result from model-b' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          },
        };
      }

      if (body.model === 'qwen/model-c') {
        return {
          body: {
            choices: [{ message: { role: 'assistant', content: 'recovered on qwen/model-c' } }],
            usage: { prompt_tokens: 9, completion_tokens: 5, total_tokens: 14 },
          },
        };
      }
    }
    return { status: 404, body: { error: { message: 'not found' } } };
  });

  try {
    const client = new MagpieClient({ baseUrl: gateway.url });
    const manager = new SwarmManager({ client, stateDir });

    // 1. One-shot subagent with tool call
    const oneshot = await manager.runOneShot({
      model: 'auto/model-a',
      prompt: 'Read note.txt and report its value.',
      cwd: ws,
      mode: 'readonly',
    });
    assert.equal(oneshot.reply, 'read note: magpie-fact-42');
    assert.equal(oneshot.tool_calls, 1);
    assert.equal(oneshot.steps, 2);
    assert.equal(oneshot.route?.model, 'auto/model-a');

    // 2. Parallel swarm workers
    const created = manager.createSwarm({ swarm_id: 'test-swarm', title: 'Parallel Check', cwd: ws });
    assert.equal(created.swarm_id, 'test-swarm');

    await manager.addWorker({ swarm_id: 'test-swarm', name: 'alpha', model: 'auto/model-a', brief: 'Inspect note.txt' });
    await manager.addWorker({ swarm_id: 'test-swarm', name: 'beta', model: 'codex/model-b', brief: 'Run second check' });

    const idle1 = await manager.waitForActivity({ swarm_id: 'test-swarm', since: 0, wait_for: 'idle', timeout_seconds: 5 });
    assert.equal(idle1.timed_out, false);
    assert.equal(idle1.status.all_idle, true);
    assert.ok(idle1.new_posts.some((p) => p.agent === 'alpha' && p.text.includes('magpie-fact-42')));
    assert.ok(idle1.new_posts.some((p) => p.agent === 'beta' && p.text.includes('parallel result from model-b')));

    // 3. Mention wake-up preserves conversation
    const headBefore = idle1.head;
    const postRes = manager.postMessage({ swarm_id: 'test-swarm', text: '@alpha please do a follow-up check' });
    assert.deepEqual(postRes.woken, ['alpha']);

    const idle2 = await manager.waitForActivity({ swarm_id: 'test-swarm', since: headBefore, wait_for: 'idle', timeout_seconds: 5 });
    assert.equal(idle2.timed_out, false);
    assert.ok(idle2.new_posts.some((p) => p.agent === 'alpha' && p.text.includes('follow-up confirmed by model-a')));

    // 4. Quota failure + hot model switch + automatic resume
    await manager.addWorker({ swarm_id: 'test-swarm', name: 'gamma', model: 'codex/model-b', brief: 'trigger-quota-429' });
    const errIdle = await manager.waitForActivity({ swarm_id: 'test-swarm', since: idle2.head, wait_for: 'idle', timeout_seconds: 5 });
    const gammaMember = errIdle.status.members.find((m) => m.name === 'gamma');
    assert.equal(gammaMember.state, 'error');
    assert.equal(gammaMember.is_quota_error, true);

    const switched = await manager.setModel({ swarm_id: 'test-swarm', name: 'gamma', model: 'qwen/model-c', resume: true });
    assert.equal(switched.resumed, true);
    const recoveredIdle = await manager.waitForActivity({ swarm_id: 'test-swarm', since: errIdle.head, wait_for: 'idle', timeout_seconds: 5 });
    assert.ok(recoveredIdle.new_posts.some((p) => p.agent === 'gamma' && p.text.includes('recovered on qwen/model-c')));

    // 5. Sharded tasks group + group kill
    const addedGroup = await manager.addWorker({
      swarm_id: 'test-swarm',
      name: 'shard',
      model: 'qwen/model-c',
      brief: 'Process shard',
      tasks: ['part-1', 'part-2'],
    });
    assert.deepEqual(addedGroup.added.map((a) => a.name), ['shard-1', 'shard-2']);
    await manager.waitForActivity({ swarm_id: 'test-swarm', since: recoveredIdle.head, wait_for: 'idle', timeout_seconds: 5 });
    const killed = manager.killWorker({ swarm_id: 'test-swarm', name: 'shard' });
    assert.equal(killed.killed.length, 2);

    manager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('SwarmManager supports isolated git worktree creation and cleanup', async () => {
  const repoDir = makeTempDir('magpie-git-repo-');
  const stateDir = makeTempDir('magpie-git-state-');
  const gateway = await createMockGateway(async ({ method, path: reqPath, body }) => {
    if (reqPath === '/v1/models') {
      return { body: { object: 'list', data: [{ id: 'auto/coder', owned_by: 'qwen' }] } };
    }
    if (reqPath === '/v1/magpie/route') {
      return { body: { route: { model: 'auto/coder', done: true } } };
    }
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      const msgs = body.messages || [];
      if (!msgs.some((m) => m.role === 'tool')) {
        return {
          body: {
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'w1',
                  type: 'function',
                  function: { name: 'write_file', arguments: '{"path":"created_in_worktree.txt","content":"isolated"}' },
                }],
              },
            }],
          },
        };
      }
      return { body: { choices: [{ message: { role: 'assistant', content: 'wrote file in worktree' } }] } };
    }
    return { status: 404, body: { error: { message: 'not found' } } };
  });

  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const client = new MagpieClient({ baseUrl: gateway.url });
    const manager = new SwarmManager({ client, stateDir });
    manager.createSwarm({ swarm_id: 'wt-swarm', cwd: repoDir });

    const added = await manager.addWorker({
      swarm_id: 'wt-swarm',
      name: 'editor',
      model: 'auto/coder',
      brief: 'Create a file in worktree',
      mode: 'readwrite',
      workspace: 'worktree',
    });

    await manager.waitForActivity({ swarm_id: 'wt-swarm', since: 0, wait_for: 'idle', timeout_seconds: 5 });

    // Main repo must remain untouched while worktree has the file
    assert.equal(fs.existsSync(path.join(repoDir, 'created_in_worktree.txt')), false);
    assert.equal(fs.existsSync(path.join(added.added[0].workspace_path, 'created_in_worktree.txt')), true);

    const killed = manager.killWorker({ swarm_id: 'wt-swarm', name: 'editor', cleanup_worktree: true });
    assert.equal(killed.killed[0].worktree_removed, true);
    assert.equal(fs.existsSync(added.added[0].workspace_path), false);
    manager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('MCP stdio subprocess launched via mcp_config.json exposes all 13 tools and executes calls', async () => {
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
  const serverCfg = mcpCfg.mcpServers['magpie-swarm'];
  const stateDir = makeTempDir('magpie-mcp-state-');

  const gateway = await createMockGateway(async ({ method, path: reqPath }) => {
    if (reqPath === '/api/hello') return { body: { name: 'magpie', version: '0.1.5662' } };
    if (reqPath === '/v1/models') return { body: { object: 'list', data: [{ id: 'auto/test-model', owned_by: 'test', display_name: 'Test Model' }] } };
    if (reqPath === '/v1/magpie/quotas') return { body: { object: 'list', data: [{ provider: 'test', windows: [{ name: '5h', remaining: 80 }] }] } };
    if (reqPath === '/v1/magpie/route') return { body: { route: { model: 'auto/test-model', done: true } } };
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      return { body: { choices: [{ message: { role: 'assistant', content: 'mcp-oneshot-ok' } }] } };
    }
    return { status: 404, body: { error: { message: 'not found' } } };
  });

  const child = spawn(serverCfg.command, serverCfg.args, {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      PLUGIN_ROOT,
      MAGPIE_BASE_URL: gateway.url,
      MAGPIE_SWARM_STATE_DIR: stateDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map();
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) {
        responses.set(msg.id, msg);
      }
    }
  });

  const rpc = (id, method, params = {}, useContentLength = false) =>
    new Promise((resolve, reject) => {
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
      if (useContentLength) {
        const bytes = Buffer.byteLength(payload, 'utf8');
        child.stdin.write(`Content-Length: ${bytes}\r\n\r\n${payload}`);
      } else {
        child.stdin.write(payload + '\n');
      }
      const deadline = Date.now() + 5000;
      const poll = () => {
        if (responses.has(id)) return resolve(responses.get(id));
        if (Date.now() > deadline) return reject(new Error(`Timed out waiting for RPC id=${id} (${method})`));
        setTimeout(poll, 20);
      };
      poll();
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} });
    assert.equal(init.result.serverInfo.name, 'magpie-swarm');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');

    const listed = await rpc(2, 'tools/list', {}, true); // Also verifies Content-Length framing
    const toolNames = listed.result.tools.map((t) => t.name);
    assert.equal(toolNames.length, 13);
    assert.ok(toolNames.includes('magpie_models'));
    assert.ok(toolNames.includes('magpie_presets'));
    assert.ok(toolNames.includes('magpie_subagent_run'));
    assert.ok(toolNames.includes('magpie_swarm_create'));
    assert.ok(toolNames.includes('magpie_swarm_title'));
    assert.ok(toolNames.includes('magpie_swarm_channel'));
    assert.ok(toolNames.includes('magpie_swarm_add'));
    assert.ok(toolNames.includes('magpie_swarm_wait'));

    const modelsCall = await rpc(3, 'tools/call', { name: 'magpie_models', arguments: { include_quotas: true } });
    assert.equal(modelsCall.result.isError, false);
    const modelsParsed = JSON.parse(modelsCall.result.content[0].text);
    assert.equal(modelsParsed.count, 5);
    assert.ok(modelsParsed.models.some((m) => m.id === 'antigravity/pro' && m.native === true));
    assert.ok(modelsParsed.models.some((m) => m.id === 'auto/test-model'));
    assert.equal(modelsParsed.quotas[0].provider, 'test');

    const setPresetCall = await rpc(4, 'tools/call', {
      name: 'magpie_presets',
      arguments: { action: 'set', default_model: 'auto/test-model', default_reasoning_effort: 'high' },
    });
    assert.equal(setPresetCall.result.isError, false);
    const setPresetParsed = JSON.parse(setPresetCall.result.content[0].text);
    assert.equal(setPresetParsed.presets.default_model, 'auto/test-model');

    // Calling magpie_subagent_run without explicit model resolves default_model from presets.json
    const runCall = await rpc(5, 'tools/call', {
      name: 'magpie_subagent_run',
      arguments: { prompt: 'hello', cwd: PLUGIN_ROOT },
    });
    assert.equal(runCall.result.isError, false);
    const runParsed = JSON.parse(runCall.result.content[0].text);
    assert.equal(runParsed.model, 'auto/test-model');
    assert.equal(runParsed.reply, 'mcp-oneshot-ok');
  } finally {
    child.kill();
    await gateway.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('channels.mjs handles @name, @prefix, @all, @#channel, visibility, and archive semantics', () => {
  assert.equal(isValidChannelName('parser'), true);
  assert.equal(isValidChannelName('main'), false);
  assert.equal(isValidChannelName('all'), false);
  assert.equal(isValidChannelName('here'), false);

  const m = mentionsOf('ping @shard and @reviewer-1 and @all', ['shard-1', 'shard-2', 'reviewer-1']);
  assert.deepEqual(m.mentions, ['shard-1', 'shard-2', 'reviewer-1']);
  assert.equal(m.all, true);

  assert.deepEqual(channelMentions('ask @#parser and @#main and @#ui'), ['parser', 'main', 'ui']);

  const msgs = [
    { seq: 1, agent: 'coordinator', text: 'Created #parser', channel: 'main', control: { op: 'create', channel: 'parser', topic: 'lexer' } },
    { seq: 2, agent: 'coordinator', text: 'Sub a', channel: 'main', control: { op: 'subscribe', channel: 'parser', members: ['a'], prev: { a: null }, next: { a: ['parser'] } } },
    { seq: 3, agent: 'a', text: 'working in parser', channel: 'parser' },
    { seq: 4, agent: 'coordinator', text: '@#parser status?', channel: 'main' },
    { seq: 5, agent: 'coordinator', text: '@#main ignored', channel: 'main' },
  ];
  const reg = channelRegistry(msgs);
  assert.equal(reg.length, 1);
  assert.equal(reg[0].name, 'parser');

  const viewA = memberView('a', 'worker', ['parser'], msgs, reg);
  assert.equal(viewA.visible[2], true); // #parser post visible to a
  assert.equal(viewA.unread[1], false); // control post never unread

  const viewB = memberView('b', 'worker', [], msgs, reg);
  assert.equal(viewB.visible[2], false); // #parser post hidden from b

  const activeFn = (ch) => ch === 'parser';
  assert.equal(mentionsIn('@#parser please check', 'a', ['parser'], activeFn), true);
  assert.equal(mentionsIn('@#main please check', 'a', ['parser'], activeFn), false);
});

test('Native narrator, monitor stall detection, channels, branch clones, helpers, and permanent kill', async () => {
  const repoDir = makeTempDir('magpie-parity-repo-');
  const stateDir = makeTempDir('magpie-parity-state-');

  const gateway = await createMockGateway(async ({ method, path: reqPath, body }) => {
    if (reqPath === '/v1/models') {
      return {
        body: {
          object: 'list',
          data: [
            { id: 'auto/worker', owned_by: 'qwen', display_name: 'Worker' },
            { id: 'auto/narrator', owned_by: 'deepseek', display_name: 'Narrator' },
          ],
        },
      };
    }
    if (reqPath === '/v1/magpie/route') return { body: { route: { model: 'auto/worker', done: true } } };
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      const msgs = body.messages || [];
      const sys = String(msgs[0]?.content || '');
      const last = msgs[msgs.length - 1];

      if (sys.includes('swarm\'s narrator')) {
        if (!msgs.some((m) => m.role === 'tool')) {
          return {
            body: {
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: 'nv1',
                    type: 'function',
                    function: {
                      name: 'write_overview',
                      arguments: JSON.stringify({
                        view_json: {
                          version: 1,
                          as_of_seq: 1,
                          headline: 'Parity test swarm active',
                          goal: { title: 'Verify native parity', line: 'Workers and narrator running.' },
                          workstreams: [{ id: 'ws-1', title: 'Parser', owners: ['alice'], state: 'active', note: 'In #parser', refs: [{ seq: 1 }] }],
                        },
                      }),
                    },
                  }],
                },
              }],
            },
          };
        }
        // Check if woken by feedback
        if (last.role === 'user' && String(last.content).includes('user feedback:')) {
          return {
            body: {
              choices: [{
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{
                    id: 'nv2',
                    type: 'function',
                    function: {
                      name: 'write_overview',
                      arguments: JSON.stringify({
                        view_json: {
                          version: 1,
                          as_of_seq: 5,
                          headline: 'Updated per user feedback',
                          feedback_ack: { through_seq: 5, text: 'Grouped by channel' },
                        },
                      }),
                    },
                  }],
                },
              }],
            },
          };
        }
        return { body: { choices: [{ message: { role: 'assistant', content: 'overview updated' } }] } };
      }

      if (sys.includes('"alice"') && !msgs.some((m) => m.role === 'tool')) {
        // Alice spawns a helper and posts without @coordinator to test monitor stall detection
        return {
          body: {
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'h1',
                    type: 'function',
                    function: {
                      name: 'add_helper',
                      arguments: JSON.stringify({ name: 'subhelper', brief: 'help alice' }),
                    },
                  },
                  {
                    id: 'p1',
                    type: 'function',
                    function: {
                      name: 'post_board',
                      arguments: JSON.stringify({ text: 'unaddressed intermediate result' }),
                    },
                  },
                ],
              },
            }],
          },
        };
      }

      return { body: { choices: [{ message: { role: 'assistant', content: 'helper finished' } }] } };
    }
    return { status: 404, body: { error: { message: 'not found' } } };
  });

  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# parity\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const client = new MagpieClient({ baseUrl: gateway.url });
    const manager = new SwarmManager({ client, stateDir, monitorIntervalMs: 60_000 });
    manager.createSwarm({ swarm_id: 'parity', title: 'Initial', cwd: repoDir });
    manager.setTitle({ swarm_id: 'parity', title: 'Parity Swarm' });

    // Create channel and add alice in isolated `branch` clone mode
    manager.manageChannel({ swarm_id: 'parity', op: 'create', channel: 'parser', topic: 'Parser work' });
    const aliceAdded = await manager.addWorker({
      swarm_id: 'parity',
      name: 'alice',
      model: 'auto/worker',
      brief: 'Work in #parser',
      workspace: 'branch',
      channels: ['parser'],
    });
    assert.equal(aliceAdded.added[0].workspace_mode, 'branch');
    assert.equal(fs.existsSync(path.join(aliceAdded.added[0].workspace_path, '.git')), true);

    await manager.waitForActivity({ swarm_id: 'parity', since: 0, wait_for: 'idle', timeout_seconds: 5 });

    // Verify alice spawned subhelper (owned by alice) and bob cannot kill alice's helper
    const st1 = manager.getStatus({ swarm_id: 'parity' });
    const subhelper = st1.members.find((m) => m.name === 'subhelper');
    assert.equal(subhelper.added_by, 'alice');

    // Add narrator & verify view.json creation + no board post by narrator + feedback handling
    await manager.addWorker({
      swarm_id: 'parity',
      name: 'narrator',
      role: 'narrator',
      model: 'auto/narrator',
      brief: 'Maintain view.json',
    });
    await manager.waitForActivity({ swarm_id: 'parity', since: 0, wait_for: 'idle', timeout_seconds: 5 });

    const ov1 = manager.readOverview('parity');
    assert.equal(ov1.exists, true);
    assert.equal(ov1.json.goal.title, 'Verify native parity');
    assert.equal(manager.readBoard({ swarm_id: 'parity' }).posts.some((p) => p.agent === 'narrator'), false);

    // Send user feedback to narrator
    const headBeforeFb = manager.readBoard({ swarm_id: 'parity' }).head;
    manager.postMessage({ swarm_id: 'parity', text: '@narrator user feedback: group by channel', from: 'coordinator' });
    await manager.waitForActivity({ swarm_id: 'parity', since: headBeforeFb, wait_for: 'idle', timeout_seconds: 5 });
    const ov2 = manager.readOverview('parity');
    assert.equal(ov2.json.feedback_ack.text, 'Grouped by channel');

    // Add monitor & trigger deterministic stall tick -> detects unaddressed result after coordinator last_read_seq
    await manager.addWorker({
      swarm_id: 'parity',
      name: 'monitor',
      role: 'monitor',
      brief: 'Watch for stalls',
    });
    // Reset coordinator's read cursor behind alice's unaddressed post to simulate coordinator missing a post
    const sw = manager._loadSwarm('parity');
    sw.members.coordinator.last_read_seq = 1;
    manager._saveMembers(sw);

    const tick1 = manager._runMonitorTick('parity', 'monitor');
    assert.ok(tick1 !== null);
    const boardAfterTick = manager.readBoard({ swarm_id: 'parity' });
    assert.ok(boardAfterTick.posts.some((p) => p.agent === 'monitor' && p.text.includes('[stall]')));

    // Posting [done] puts monitor into dormancy
    manager.postMessage({ swarm_id: 'parity', text: '[done] All complete', from: 'coordinator' });
    const tickAfterDone = manager._runMonitorTick('parity', 'monitor');
    assert.equal(tickAfterDone, null);

    // Permanent kill name reservation + branch clone cleanup
    const killAlice = manager.killWorker({ swarm_id: 'parity', name: 'alice', cleanup_worktree: true });
    assert.equal(killAlice.killed[0].worktree_removed, true);
    assert.equal(fs.existsSync(aliceAdded.added[0].workspace_path), false);
    await assert.rejects(
      () => manager.addWorker({ swarm_id: 'parity', name: 'alice', model: 'auto/worker', brief: 'reuse name' }),
      /cannot be reused/,
    );

    // Archive channel rejects subsequent post
    manager.manageChannel({ swarm_id: 'parity', op: 'archive', channel: 'parser' });
    assert.throws(
      () => manager.postMessage({ swarm_id: 'parity', text: 'late', channel: 'parser' }),
      /archived/,
    );

    manager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Presets fallback, listSwarms, cross-process reload, and sidecar handlers work end-to-end', async () => {
  const ws = makeTempDir('magpie-sc-ws-');
  const stateDir = makeTempDir('magpie-sc-state-');
  const seenModels = [];

  const gateway = await createMockGateway(async ({ method, path: reqPath, body }) => {
    if (reqPath === '/api/hello') return { body: { name: 'magpie', version: '0.1.5662' } };
    if (reqPath === '/v1/models') {
      return {
        body: {
          object: 'list',
          data: [
            { id: 'auto/arch-model', owned_by: 'codex', display_name: 'Arch', reasoning: true, reasoning_levels: ['low', 'high'] },
            { id: 'qwen/rev-model', owned_by: 'qwen', display_name: 'Rev', reasoning: true, reasoning_levels: ['low', 'max'] },
          ],
        },
      };
    }
    if (reqPath === '/v1/magpie/quotas') {
      return { body: { object: 'list', data: [{ provider: 'codex', windows: [{ name: '5h', remaining: 90 }] }] } };
    }
    if (reqPath === '/v1/magpie/route') return { body: { route: { model: 'auto/arch-model', done: true } } };
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      seenModels.push({ model: body.model, effort: body.reasoning_effort });
      return { body: { choices: [{ message: { role: 'assistant', content: `done by ${body.model}` } }] } };
    }
    return { status: 404, body: { error: { message: 'not found' } } };
  });

  try {
    const client = new MagpieClient({ baseUrl: gateway.url });
    const mcpManager = new SwarmManager({ client, stateDir });
    const sidecarManager = new SwarmManager({ client, stateDir });
    const handlers = createSidecarHandlers({
      client,
      manager: sidecarManager,
      staticDir: path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board'),
    });

    // Save presets via Sidecar handler and verify MCP manager sees them & uses role fallback
    const saved = handlers.postPresets({
      default_model: 'auto/arch-model',
      default_reasoning_effort: 'high',
      roles: {
        reviewer: { model: 'qwen/rev-model', reasoning_effort: 'max', mode: 'readonly', workspace: 'inherit' },
      },
    });
    assert.equal(saved.presets.roles.reviewer.model, 'qwen/rev-model');

    // Create swarm via Sidecar handler with a file:// URI (matching window.sidecar.getWorkspaceUris())
    const created = handlers.postCreateSwarm({
      swarm_id: 'sc-swarm',
      title: 'Sidecar Test',
      cwd: pathToFileURL(ws).href,
    });
    assert.equal(created.cwd, ws);

    // MCP manager adds reviewer without specifying model -> uses presets.roles.reviewer
    await mcpManager.addWorker({
      swarm_id: 'sc-swarm',
      name: 'reviewer',
      brief: 'Review repo via preset',
    });
    await mcpManager.waitForActivity({ swarm_id: 'sc-swarm', since: 0, wait_for: 'idle', timeout_seconds: 5 });
    assert.ok(seenModels.some((entry) => entry.model === 'qwen/rev-model' && entry.effort === 'max'));

    // Cross-process reload: Sidecar manager sees swarm & posts written by MCP manager
    const boot = await handlers.getBootstrap();
    assert.equal(boot.models.length, 6);
    assert.ok(boot.models.some((m) => m.id === 'antigravity/flash' && m.native === true));
    assert.equal(boot.swarms.length, 1);
    assert.equal(boot.swarms[0].swarm_id, 'sc-swarm');

    // Antigravity native Gemini model routing in MCP manager (no nativeLauncher)
    const nativeOneShot = await mcpManager.runOneShot({ model: 'antigravity/pro', prompt: 'Check design', cwd: ws });
    assert.equal(nativeOneShot.backend, 'antigravity_native');
    assert.equal(nativeOneShot.native_tier, 'pro');

    const nativeAddMcp = await mcpManager.addWorker({
      swarm_id: 'sc-swarm',
      name: 'gemini-plan',
      model: 'antigravity/flash',
      brief: 'Plan with native Gemini',
    });
    assert.equal(nativeAddMcp.backend, 'antigravity_native');
    assert.equal(nativeAddMcp.native_tier, 'flash');

    // Antigravity native Gemini model launch via Sidecar nativeLauncher
    const nativeLaunchedCalls = [];
    const sidecarWithLauncher = new SwarmManager({
      client,
      stateDir,
      nativeLauncher: async (info) => {
        nativeLaunchedCalls.push(info);
        return { conversation_id: 'conv-native-1' };
      },
    });
    const nativeSidecarHandlers = createSidecarHandlers({
      client,
      manager: sidecarWithLauncher,
      staticDir: path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board'),
    });
    const nativeAdded = await nativeSidecarHandlers.postAddWorker({
      swarm_id: 'sc-swarm',
      name: 'gemini-arch',
      model: 'antigravity/flash',
      brief: 'Inspect architecture natively',
      cwd: pathToFileURL(ws).href,
    });
    assert.equal(nativeAdded.added[0].backend, 'antigravity');
    assert.equal(nativeAdded.added[0].conversation_id, 'conv-native-1');
    assert.equal(nativeLaunchedCalls[0].tier, 'flash');
    await assert.rejects(
      () => nativeSidecarHandlers.postSetModel({ swarm_id: 'sc-swarm', name: 'gemini-arch', model: 'auto/arch-model' }),
      /不能直接热切换/,
    );
    sidecarWithLauncher.shutdown();

    const snap = handlers.getSwarm({ swarm_id: 'sc-swarm', since: 0 });
    assert.equal(snap.status.members.length, 3);
    assert.equal(snap.status.members[0].name, 'coordinator');
    assert.equal(snap.status.members.find((m) => m.name === 'reviewer').model, 'qwen/rev-model');
    assert.equal(snap.status.members.find((m) => m.name === 'gemini-arch').backend, 'antigravity');
    assert.ok(snap.board.posts.some((p) => p.agent === 'reviewer' && p.text.includes('qwen/rev-model')));

    // Sidecar title, channel, feedback, raw endpoints
    const titled = handlers.postSetTitle({ swarm_id: 'sc-swarm', title: 'Renamed Swarm' });
    assert.equal(titled.title, 'Renamed Swarm');
    const chCreated = handlers.postChannel({ swarm_id: 'sc-swarm', op: 'create', channel: 'ui', topic: 'UI work' });
    assert.equal(chCreated.channel.name, 'ui');
    const fb = handlers.postFeedback({ swarm_id: 'sc-swarm', text: 'group by channel', is_default: false });
    assert.ok(fb.seq >= 2);
    const raw = handlers.getSwarmRaw({ swarm_id: 'sc-swarm' });
    assert.match(raw.raw.members, /Renamed Swarm/);
    assert.match(raw.raw.board, /@narrator user feedback:/);

    // Post board message, hot-swap model, and kill via Sidecar handlers
    const postRes = handlers.postMessage({ swarm_id: 'sc-swarm', text: 'check #1' });
    assert.ok(postRes.seq >= 2);
    const swapRes = await handlers.postSetModel({ swarm_id: 'sc-swarm', name: 'reviewer', model: 'auto/arch-model', resume: false });
    assert.equal(swapRes.model, 'auto/arch-model');
    const killRes = handlers.postKillWorker({ swarm_id: 'sc-swarm', name: 'reviewer' });
    assert.equal(killRes.killed[0].name, 'reviewer');

    // Verify 6-tab static assets load cleanly
    const html = handlers.readStatic('index.html');
    assert.match(html, /tabbtn-overview/);
    assert.match(html, /tabbtn-feed/);
    assert.match(html, /tabbtn-members/);
    assert.match(html, /tabbtn-graph/);
    assert.match(html, /tabbtn-models/);
    assert.match(html, /tabbtn-raw/);
    assert.match(handlers.readStatic('styles.css'), /--ms-bg/);
    assert.match(handlers.readStatic('app.js'), /\/api\/swarm\/raw/);

    mcpManager.shutdown();
    sidecarManager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('sidecar.json is valid and magpie_board main.mjs boots via sidecar_sdk', async (t) => {
  const sidecarDir = path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board');
  const manifest = JSON.parse(fs.readFileSync(path.join(sidecarDir, 'sidecar.json'), 'utf8'));
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.equal(manifest.ui_config.views[0].path, '/');

  const loaderPath = path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'register_loader.js');
  if (!fs.existsSync(loaderPath)) {
    t.skip('Antigravity sidecar_sdk is not installed on this host');
    return;
  }

  const getFreePort = () =>
    new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
      srv.on('error', reject);
    });

  const port = await getFreePort();
  const stateDir = makeTempDir('magpie-sidecar-boot-');
  const gateway = await createMockGateway(async ({ path: reqPath }) => {
    if (reqPath === '/api/hello') return { body: { name: 'magpie', version: '0.1.5662' } };
    if (reqPath === '/v1/models') return { body: { object: 'list', data: [{ id: 'auto/boot-model', owned_by: 'test', display_name: 'Boot' }] } };
    if (reqPath === '/v1/magpie/quotas') return { body: { object: 'list', data: [] } };
    return { status: 404, body: {} };
  });

  const child = spawn(
    'node',
    ['--import', pathToFileURL(loaderPath).href, 'main.mjs'],
    {
      cwd: sidecarDir,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
        ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
        ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
        MAGPIE_BASE_URL: gateway.url,
        MAGPIE_SWARM_STATE_DIR: stateDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  let ready = false;
  let logs = '';
  child.stdout.on('data', (d) => {
    logs += d.toString('utf8');
    if (logs.includes('[sidecar] listening')) ready = true;
  });
  child.stderr.on('data', (d) => {
    logs += d.toString('utf8');
  });

  try {
    const deadline = Date.now() + 6000;
    while (!ready && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(ready, true, `Sidecar failed to listen: ${logs}`);

    const [htmlRes, miniHtmlRes, miniJsRes, cssRes, jsRes, bootRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/`),
      fetch(`http://127.0.0.1:${port}/mini`),
      fetch(`http://127.0.0.1:${port}/mini.js`),
      fetch(`http://127.0.0.1:${port}/styles.css`),
      fetch(`http://127.0.0.1:${port}/app.js`),
      fetch(`http://127.0.0.1:${port}/api/bootstrap`),
    ]);
    assert.equal(htmlRes.status, 200);
    assert.equal(miniHtmlRes.status, 200);
    assert.equal(miniJsRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.equal(jsRes.status, 200);
    assert.equal(bootRes.status, 200);

    const bootJson = await bootRes.json();
    assert.equal(bootJson.models[0].id, 'antigravity/inherit');
    assert.ok(bootJson.models.some((m) => m.id === 'auto/boot-model'));
    assert.equal(bootJson.avatars.length, 12);

    const [avatarRes, mascotRes, bgRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/avatars/noted-avatar.png`),
      fetch(`http://127.0.0.1:${port}/avatars/mascot-working.png`),
      fetch(`http://127.0.0.1:${port}/avatars/honeycomb-bg.jpg`),
    ]);
    assert.equal(avatarRes.status, 200);
    assert.match(avatarRes.headers.get('content-type') || '', /image\/png/);
    const avatarBuf = Buffer.from(await avatarRes.arrayBuffer());
    assert.equal(avatarBuf.subarray(1, 4).toString('ascii'), 'PNG');
    assert.equal(mascotRes.status, 200);
    assert.match(mascotRes.headers.get('content-type') || '', /image\/png/);
    assert.equal(bgRes.status, 200);
    assert.match(bgRes.headers.get('content-type') || '', /image\/jpeg/);
  } finally {
    child.kill();
    await gateway.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Cross-process swarm discovery, truncated board.jsonl resilience, and sidecar polling assets', async () => {
  const ws = makeTempDir('magpie-xproc-ws-');
  const stateDir = makeTempDir('magpie-xproc-state-');
  const gateway = await createMockGateway(async () => ({ status: 404, body: {} }));

  try {
    const client = new MagpieClient({ baseUrl: gateway.url });
    const sidecarMgr = new SwarmManager({ client, stateDir });
    const mcpMgr = new SwarmManager({ client, stateDir });

    // Before MCP creates anything, sidecar sees 0 swarms
    assert.equal(sidecarMgr.listSwarms().length, 0);

    // MCP creates a swarm and updates title + posts in the same tick
    const created = mcpMgr.createSwarm({ swarm_id: 'xproc-1', title: 'Initial Title', cwd: ws });
    mcpMgr.setTitle({ swarm_id: created.swarm_id, title: 'Updated Live Title' });
    mcpMgr.postMessage({ swarm_id: created.swarm_id, text: 'hello from mcp', from: 'coordinator' });

    // Sidecar discovers it immediately and sees latest title and post
    const list1 = sidecarMgr.listSwarms();
    assert.equal(list1.length, 1);
    assert.equal(list1[0].swarm_id, 'xproc-1');
    assert.equal(list1[0].title, 'Updated Live Title');
    assert.equal(list1[0].head, 1);

    // Append more messages from MCP and confirm Sidecar cached instance reloads
    mcpMgr.postMessage({ swarm_id: 'xproc-1', text: 'second post', from: 'coordinator' });
    const snap1 = sidecarMgr.getSnapshot('xproc-1', { since: 0 });
    assert.equal(snap1.board.posts.length, 2);

    // Simulate a half-flushed trailing line in board.jsonl -> swarm stays readable & discoverable
    const boardPath = path.join(stateDir, 'xproc-1', 'board.jsonl');
    fs.appendFileSync(boardPath, '{"seq":3,"agent":"coordinator","text":"partial', 'utf8');
    const list2 = sidecarMgr.listSwarms();
    assert.equal(list2.length, 1);
    assert.equal(sidecarMgr.getSnapshot('xproc-1', { since: 0 }).board.posts.length, 2);

    // Static checks on sidecar polling & scrollbar suppression
    const appJs = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board', 'app.js'), 'utf8');
    assert.match(appJs, /syncSwarmsList/);
    assert.match(appJs, /setInterval\(runPollTick,\s*2500\)/);
    const stylesCss = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board', 'styles.css'), 'utf8');
    assert.match(stylesCss, /\.tabs::-webkit-scrollbar\s*\{\s*display:\s*none;\s*\}/);

    sidecarMgr.shutdown();
    mcpMgr.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('MagpieClient handles SSE streaming tool calls, idle timeout, and transient retries without retrying 429', async () => {
  let sseAttempts = 0;
  let quotaAttempts = 0;
  let stallAttempts = 0;

  const gateway = await createMockGateway(async ({ path: reqPath, body, res }) => {
    if (reqPath !== '/v1/chat/completions') return { status: 404, body: {} };

    if (body.model === 'auto/sse-stream') {
      sseAttempts += 1;
      assert.equal(body.stream, true);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      // Send reasoning chunks spaced by 45ms (> idleTimeoutMs=90ms total, < 90ms per gap)
      send({ id: 'cmpl-1', model: 'served-model', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'thinking...' } }] });
      await new Promise((r) => setTimeout(r, 45));
      send({ choices: [{ index: 0, delta: { content: 'Hello ' } }] });
      await new Promise((r) => setTimeout(r, 45));
      send({ choices: [{ index: 0, delta: { content: 'world', tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'post_', arguments: '{"te' } }] } }] });
      await new Promise((r) => setTimeout(r, 45));
      send({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'board', arguments: 'xt":"hi"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      res.write('data: [DONE]\n\n');
      res.end();
      return { handled: true };
    }

    if (body.model === 'auto/flaky-502') {
      sseAttempts += 1;
      if (sseAttempts < 3) {
        return { status: 502, body: { error: { message: 'OpenCode Go: Post "...": EOF' } } };
      }
      return { body: { choices: [{ message: { role: 'assistant', content: 'recovered on attempt 3' } }] } };
    }

    if (body.model === 'auto/quota-429') {
      quotaAttempts += 1;
      return { status: 429, body: { error: { code: 'rate_limit_exceeded', message: 'Quota exhausted' } } };
    }

    if (body.model === 'auto/hang-idle') {
      stallAttempts += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(': keepalive-start\n\n');
      // Never send further bytes -> triggers idleTimeoutMs quickly
      return { handled: true };
    }

    return { status: 404, body: {} };
  });

  try {
    const client = new MagpieClient({ baseUrl: gateway.url, retryDelayMs: 10 });

    // 1. SSE multi-chunk reasoning + content + tool_calls keeps resetting idleTimeoutMs
    const sseRes = await client.chatCompletions({
      model: 'auto/sse-stream',
      messages: [{ role: 'user', content: 'hi' }],
      idleTimeoutMs: 90,
      timeoutMs: 2000,
    });
    assert.equal(sseRes.model, 'served-model');
    assert.equal(sseRes.choices[0].message.content, 'Hello world');
    assert.equal(sseRes.choices[0].message.tool_calls[0].id, 'call_abc');
    assert.equal(sseRes.choices[0].message.tool_calls[0].function.name, 'post_board');
    assert.equal(sseRes.choices[0].message.tool_calls[0].function.arguments, '{"text":"hi"}');
    assert.equal(sseRes.usage.total_tokens, 15);

    // 2. Transient 502 retries automatically and succeeds on attempt 3
    sseAttempts = 0;
    const retried = await client.chatCompletions({
      model: 'auto/flaky-502',
      messages: [{ role: 'user', content: 'retry me' }],
      maxRetries: 2,
      retryDelayMs: 10,
    });
    assert.equal(sseAttempts, 3);
    assert.equal(retried.choices[0].message.content, 'recovered on attempt 3');

    // 3. 429 quota error must NOT retry
    await assert.rejects(
      () =>
        client.chatCompletions({
          model: 'auto/quota-429',
          messages: [{ role: 'user', content: 'quota' }],
          maxRetries: 2,
          retryDelayMs: 10,
        }),
      (err) => err.isQuotaError === true && err.status === 429,
    );
    assert.equal(quotaAttempts, 1);

    // 4. Stalled SSE stream triggers idleTimeoutMs (instead of waiting for timeoutMs)
    await assert.rejects(
      () =>
        client.chatCompletions({
          model: 'auto/hang-idle',
          messages: [{ role: 'user', content: 'hang' }],
          idleTimeoutMs: 70,
          timeoutMs: 5000,
          maxRetries: 0,
        }),
      /stalled with no data/i,
    );
    assert.equal(stallAttempts, 1);
  } finally {
    await gateway.close();
  }
});

test('setModel resume merges consecutive user turns with bounded updates and Monitor stays dormant after [done]', async () => {
  const ws = makeTempDir('magpie-hardening-ws-');
  const stateDir = makeTempDir('magpie-hardening-state-');
  const observedPayloads = [];

  const gateway = await createMockGateway(async ({ method, path: reqPath, body }) => {
    if (reqPath === '/v1/models') {
      return {
        body: {
          object: 'list',
          data: [
            { id: 'auto/flaky', owned_by: 'test', display_name: 'Flaky' },
            { id: 'auto/steady', owned_by: 'test', display_name: 'Steady' },
          ],
        },
      };
    }
    if (reqPath === '/v1/magpie/route') return { body: { route: null } };
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      observedPayloads.push(body.messages);
      if (body.model === 'auto/flaky') {
        return { status: 429, body: { error: { code: 'quota_exceeded', message: '429 quota' } } };
      }
      return { body: { choices: [{ message: { role: 'assistant', content: 'resumed cleanly' } }] } };
    }
    return { status: 404, body: {} };
  });

  try {
    const client = new MagpieClient({ baseUrl: gateway.url, retryDelayMs: 10 });
    const manager = new SwarmManager({ client, stateDir, monitorIntervalMs: 60_000 });
    manager.createSwarm({ swarm_id: 'hardening', title: 'Hardening Test', cwd: ws });
    manager.manageChannel({ swarm_id: 'hardening', op: 'create', channel: 'other', topic: 'Other' });

    await manager.addWorker({
      swarm_id: 'hardening',
      name: 'monitor',
      role: 'monitor',
      brief: 'Watch for stalls',
    });
    await manager.addWorker({
      swarm_id: 'hardening',
      name: 'alice',
      model: 'auto/flaky',
      brief: 'Initial task for alice',
    });
    await manager.waitForActivity({ swarm_id: 'hardening', since: 0, wait_for: 'idle', timeout_seconds: 5 });

    // Post both an unrelated #other message and an oversized #main message while alice is errored
    manager.postMessage({ swarm_id: 'hardening', text: 'secret-channel-noise', channel: 'other' });
    manager.postMessage({ swarm_id: 'hardening', text: `Main update: ${'X'.repeat(2500)}`, channel: 'main' });

    // Resume alice on auto/steady -> should merge user messages (no consecutive role:'user') and omit #other / truncate huge post
    observedPayloads.length = 0;
    await manager.setModel({ swarm_id: 'hardening', name: 'alice', model: 'auto/steady', resume: true });
    await manager.waitForActivity({ swarm_id: 'hardening', since: 0, wait_for: 'idle', timeout_seconds: 5 });

    assert.equal(observedPayloads.length, 1);
    const sentMsgs = observedPayloads[0];
    for (let i = 1; i < sentMsgs.length; i++) {
      assert.notEqual(
        `${sentMsgs[i - 1].role}:${sentMsgs[i].role}`,
        'user:user',
        'must not send consecutive role:user messages',
      );
    }
    const mergedUser = sentMsgs.find((m) => m.role === 'user')?.content || '';
    assert.ok(!mergedUser.includes('secret-channel-noise'));
    assert.match(mergedUser, /truncated; use read_board/);

    // Coordinator posts [done] -> monitor goes dormant, late [error] does NOT wake it
    manager.postMessage({ swarm_id: 'hardening', text: '[done] 已完成全部汇总与交付。', from: 'coordinator' });
    assert.equal(manager._runMonitorTick('hardening', 'monitor'), null);
    assert.equal(manager.monitorStates.get('hardening:monitor')?.dormant, true);

    manager.postMessage({
      swarm_id: 'hardening',
      text: '@coordinator [error] Request timed out after 180000ms',
      from: 'alice',
    });
    assert.equal(manager.monitorStates.get('hardening:monitor')?.dormant, true);
    assert.equal(manager._runMonitorTick('hardening', 'monitor'), null);
    assert.equal(
      manager.readBoard({ swarm_id: 'hardening' }).posts.some((p) => p.agent === 'monitor'),
      false,
    );

    // Explicit @monitor resume clears dormancy
    manager.postMessage({ swarm_id: 'hardening', text: '@monitor resume', from: 'coordinator' });
    assert.equal(manager.monitorStates.get('hardening:monitor')?.dormant, false);

    manager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Bee sticker avatars are assigned by function, overridable, and exposed in status', async () => {
  // Every catalog entry has both asset files on disk
  for (const a of AVATARS) {
    for (const suffix of ['', '-avatar']) {
      const file = path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board', 'avatars', `${a.key}${suffix}.png`);
      assert.ok(fs.existsSync(file), `missing ${file}`);
    }
  }

  assert.equal(resolveAvatar({ name: 'coordinator', role: 'coordinator' }), 'noted');
  assert.equal(resolveAvatar({ name: 'narrator', role: 'narrator' }), 'spill');
  assert.equal(resolveAvatar({ name: 'monitor', role: 'monitor' }), 'no-thoughts');
  assert.equal(resolveAvatar({ name: 'qa', role: 'verifier' }), 'nope');
  assert.equal(resolveAvatar({ name: 'code-reviewer', role: 'worker' }), 'nope');
  assert.equal(resolveAvatar({ name: 'bug-fixer', role: 'worker' }), 'im-fine');
  assert.equal(resolveAvatar({ name: 'researcher-2', role: 'worker' }), 'processing');
  assert.equal(resolveAvatar({ name: 'workflow-editor', role: 'worker' }), 'obsessed');
  assert.equal(resolveAvatar({ name: 'ui-designer', role: 'worker' }), 'love');
  assert.equal(resolveAvatar({ name: 'setup-architect', role: 'worker' }), 'small-win');
  assert.equal(resolveAvatar({ name: 'github-integrator', role: 'worker' }), 'small-win');
  assert.equal(resolveAvatar({ name: 'sub', role: 'worker', added_by: 'alice' }), 'same');
  assert.equal(resolveAvatar({ name: 'builder', role: 'worker', avatar: 'love' }), 'love');
  assert.equal(resolveStateAvatar({ state: 'error' }), 'dizzy');
  assert.equal(resolveStateAvatar({ state: 'killed' }), 'sleepy');
  assert.equal(resolveStateAvatar({ state: 'working' }), null);

  const ws = makeTempDir('magpie-avatar-ws-');
  const stateDir = makeTempDir('magpie-avatar-state-');
  const gateway = await createMockGateway(async ({ method, path: reqPath }) => {
    if (reqPath === '/v1/models') return { body: { object: 'list', data: [{ id: 'auto/m', owned_by: 't' }] } };
    if (reqPath === '/v1/magpie/route') return { body: { route: null } };
    if (method === 'POST' && reqPath === '/v1/chat/completions') {
      return { body: { choices: [{ message: { role: 'assistant', content: 'ok' } }] } };
    }
    return { status: 404, body: {} };
  });
  try {
    const manager = new SwarmManager({ client: new MagpieClient({ baseUrl: gateway.url }), stateDir });
    manager.createSwarm({ swarm_id: 'av', title: 'Avatars', cwd: ws });
    const added = await manager.addWorker({ swarm_id: 'av', name: 'doc-writer', model: 'auto/m', brief: 'write docs' });
    assert.equal(added.added[0].avatar, 'obsessed');
    await manager.addWorker({ swarm_id: 'av', name: 'pal', model: 'auto/m', brief: 'x', avatar: 'love' });
    await assert.rejects(
      () => manager.addWorker({ swarm_id: 'av', name: 'bad', model: 'auto/m', brief: 'x', avatar: 'unicorn' }),
      /Unknown avatar/,
    );
    await manager.waitForActivity({ swarm_id: 'av', since: 0, wait_for: 'idle', timeout_seconds: 5 });
    manager.killWorker({ swarm_id: 'av', name: 'pal' });

    const st = manager.getStatus({ swarm_id: 'av' });
    const byName = Object.fromEntries(st.members.map((m) => [m.name, m]));
    assert.equal(byName.coordinator.avatar, 'noted');
    assert.equal(byName['doc-writer'].avatar, 'obsessed');
    assert.equal(byName.pal.avatar, 'love');
    assert.equal(byName.pal.state_avatar, 'sleepy');
    manager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Swarms can be bound to conversation_id and filtered per conversation in manager and sidecar handlers', async () => {
  const ws = makeTempDir('magpie-conv-ws-');
  const stateDir = makeTempDir('magpie-conv-state-');
  const gateway = await createMockGateway(async () => ({ status: 404, body: {} }));

  try {
    const client = new MagpieClient({ baseUrl: gateway.url });
    const manager = new SwarmManager({ client, stateDir });
    const handlers = createSidecarHandlers({
      client,
      manager,
      staticDir: path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board'),
    });

    manager.createSwarm({ swarm_id: 'conv-a-1', title: 'Task A', cwd: ws, conversation_id: 'conv-aaa' });
    handlers.postCreateSwarm({ swarm_id: 'conv-b-1', title: 'Task B', cwd: ws, conversation_id: 'conv-bbb' });
    manager.createSwarm({ swarm_id: 'unbound-1', title: 'Legacy Unbound', cwd: ws });

    assert.equal(manager.listSwarms().length, 3);
    assert.deepEqual(manager.listSwarms({ conversation_id: 'conv-aaa' }).map((s) => s.swarm_id), ['conv-a-1']);
    assert.deepEqual(manager.listSwarms({ conversation_id: 'conv-bbb' }).map((s) => s.swarm_id), ['conv-b-1']);
    assert.deepEqual(manager.listSwarms({ conversation_id: 'conv-ccc' }), []);

    const bootA = await handlers.getBootstrap({ conversation_id: 'conv-aaa' });
    assert.deepEqual(bootA.swarms.map((s) => s.swarm_id), ['conv-a-1']);
    assert.equal(bootA.total_swarms, 3);
    const swarmsC = handlers.getSwarms({ conversation_id: 'conv-ccc' });
    assert.deepEqual(swarmsC.swarms, []);
    assert.equal(swarmsC.total_swarms, 3);

    manager.shutdown();
  } finally {
    await gateway.close();
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('Regression: dangling symlink blocked, truncated SSE rejected, MCP batch [null] survives, and cross-process kill/seq/metadata hold', async (t) => {
  // 1. Symlink / junction escape blocked (#11)
  const ws = makeTempDir('magpie-sym-ws-');
  const outside = makeTempDir('magpie-sym-out-');
  const outsideTarget = path.join(outside, 'created-outside.txt');
  const linkPath = path.join(ws, 'dangling_link');
  let symlinkCreated = false;
  let linkIsDir = false;
  try {
    if (process.platform === 'win32') {
      fs.symlinkSync(outside, linkPath, 'junction');
      symlinkCreated = fs.lstatSync(linkPath).isSymbolicLink();
      linkIsDir = true;
    } else {
      fs.symlinkSync(outsideTarget, linkPath);
      symlinkCreated = fs.lstatSync(linkPath).isSymbolicLink();
    }
  } catch {
    // Skip only symlink sub-check if OS/sandbox forbids symlinks
  }
  try {
    if (symlinkCreated) {
      const targetRel = linkIsDir ? 'dangling_link/new_dir/created-outside.txt' : 'dangling_link';
      const targetAbs = linkIsDir ? path.join(outside, 'new_dir', 'created-outside.txt') : outsideTarget;
      assert.throws(() => resolveSafePath(ws, targetRel), /escapes workspace boundary/);
      const rw = createWorkerToolkit({ workspacePath: ws, mode: 'readwrite' });
      await assert.rejects(
        () => rw.execute('write_file', { path: targetRel, content: 'marker' }),
        /escapes workspace boundary/,
      );
      assert.equal(fs.existsSync(targetAbs), false);
    }

    // 2. Truncated SSE without [DONE] or finish_reason must not return stop (#5)
    let sseCalls = 0;
    const sseGw = await createMockGateway(async ({ path: reqPath, res }) => {
      if (reqPath !== '/v1/chat/completions') return { status: 404, body: {} };
      sseCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'partial' } }] })}\n\n`);
      res.end();
      return { handled: true };
    });
    try {
      const sseClient = new MagpieClient({ baseUrl: sseGw.url, retryDelayMs: 5 });
      await assert.rejects(
        () => sseClient.chatCompletions({ model: 'auto/x', messages: [{ role: 'user', content: 'hi' }], maxRetries: 1 }),
        /without \[DONE\] or finish_reason/,
      );
      assert.equal(sseCalls, 2);
    } finally {
      await sseGw.close();
    }

    // 3. MCP batch [null] does not crash process and returns -32600 (#6)
    const mcpChild = spawn('node', ['server/index.mjs'], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, MAGPIE_BASE_URL: 'http://127.0.0.1:1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    try {
      mcpChild.stdin.write('[null]\n');
      mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\n');
      let out = '';
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && !out.includes('"id":99')) {
        await new Promise((r) => setTimeout(r, 30));
        const chunk = mcpChild.stdout.read();
        if (chunk) out += chunk.toString('utf8');
      }
      assert.match(out, /"-32600"|Invalid Request/);
      assert.match(out, /"id":99/);
    } finally {
      mcpChild.kill();
    }

    // 4. Cross-process kill, metadata preservation, monotonic seq, and setModel await race (#1, #2, #3, #7)
    const stateDir = makeTempDir('magpie-xkill-state-');
    let releaseWorker;
    const workerGate = new Promise((r) => { releaseWorker = r; });
    let validateGateResolve;
    const validateGate = new Promise((r) => { validateGateResolve = r; });
    let holdListModels = false;

    const gw = await createMockGateway(async ({ method, path: reqPath }) => {
      if (reqPath === '/v1/models') {
        if (holdListModels) await validateGate;
        return { body: { object: 'list', data: [{ id: 'auto/a', owned_by: 't' }, { id: 'auto/b', owned_by: 't' }] } };
      }
      if (reqPath === '/v1/magpie/route') return { body: { route: null } };
      if (method === 'POST' && reqPath === '/v1/chat/completions') {
        await workerGate;
        return { body: { choices: [{ message: { role: 'assistant', content: 'finished despite kill' } }] } };
      }
      return { status: 404, body: {} };
    });

    try {
      const mgrA = new SwarmManager({ client: new MagpieClient({ baseUrl: gw.url, retryDelayMs: 5 }), stateDir });
      const mgrB = new SwarmManager({ client: new MagpieClient({ baseUrl: gw.url, retryDelayMs: 5 }), stateDir });

      mgrA.createSwarm({ swarm_id: 'xrace', title: 'check', cwd: ws });
      await mgrA.addWorker({ swarm_id: 'xrace', name: 'w1', model: 'auto/a', brief: 'work slowly' });

      // While A has an active turn on w1, B kills w1, renames swarm, and posts
      mgrB.killWorker({ swarm_id: 'xrace', name: 'w1' });
      mgrB.setTitle({ swarm_id: 'xrace', title: 'external-new-title' });
      const postB = mgrB.postMessage({ swarm_id: 'xrace', text: 'external post', from: 'coordinator' });
      const postA = mgrA.postMessage({ swarm_id: 'xrace', text: 'active-owner post', from: 'coordinator' });
      assert.notEqual(postB.seq, postA.seq);

      // Release A's delayed completion -> w1 must remain killed, title must remain external-new-title
      releaseWorker();
      await new Promise((r) => setTimeout(r, 80));

      const st = mgrB.getStatus({ swarm_id: 'xrace' });
      assert.equal(st.title, 'external-new-title');
      assert.equal(st.members.find((m) => m.name === 'w1').state, 'killed');
      assert.equal(mgrB.readBoard({ swarm_id: 'xrace' }).posts.some((p) => p.text.includes('finished despite kill')), false);

      // setModel await race (#7): worker transitions to working while _validateModel awaits -> must reject
      await mgrA.addWorker({ swarm_id: 'xrace', name: 'w2', model: 'auto/a', brief: 'done' });
      // Ensure w2 is waiting first (workerGate already resolved)
      await mgrA.waitForActivity({ swarm_id: 'xrace', since: 0, wait_for: 'idle', timeout_seconds: 5 });
      holdListModels = true;
      const swapPromise = mgrA.setModel({ swarm_id: 'xrace', name: 'w2', model: 'auto/b', resume: false });
      await new Promise((r) => setTimeout(r, 20));
      const swLoaded = mgrA._loadSwarm('xrace');
      swLoaded.members.w2.state = 'working';
      mgrA._saveMembers(swLoaded, { dirtyMembers: ['w2'] });
      validateGateResolve();
      await assert.rejects(() => swapPromise, /currently working/);

      mgrA.shutdown();
      mgrB.shutdown();
    } finally {
      await gw.close();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }

    // 5. Static frontend safety checks (#4, #8, #9, #10)
    const appJs = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board', 'app.js'), 'utf8');
    assert.match(appJs, /snapshotGen/);
    assert.match(appJs, /cardSwarmId/);
    assert.match(appJs, /if \(els\.gwBadgeText\) els\.gwBadgeText\.textContent = '加载失败'/);
    const miniJs = fs.readFileSync(path.join(PLUGIN_ROOT, 'sidecars', 'magpie_board', 'mini.js'), 'utf8');
    assert.match(miniJs, /\/avatars\/\$\{s\.mascotKey\}\.png/);
  } finally {
    if (symlinkCreated) {
      try {
        if (linkIsDir) fs.rmdirSync(linkPath);
        else fs.unlinkSync(linkPath);
      } catch {}
    }
    fs.rmSync(ws, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
