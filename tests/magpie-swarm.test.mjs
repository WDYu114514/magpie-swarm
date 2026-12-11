import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { MagpieClient } from '../server/magpie-client.mjs';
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
      const result = await handler({ method: req.method, path: url.pathname, searchParams: url.searchParams, headers: req.headers, body });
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

test('MCP stdio subprocess launched via mcp_config.json exposes all 11 tools and executes calls', async () => {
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
    assert.equal(toolNames.length, 11);
    assert.ok(toolNames.includes('magpie_models'));
    assert.ok(toolNames.includes('magpie_presets'));
    assert.ok(toolNames.includes('magpie_subagent_run'));
    assert.ok(toolNames.includes('magpie_swarm_create'));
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
    assert.equal(snap.status.members.length, 2);
    assert.equal(snap.status.members.find((m) => m.name === 'reviewer').model, 'qwen/rev-model');
    assert.equal(snap.status.members.find((m) => m.name === 'gemini-arch').backend, 'antigravity');
    assert.ok(snap.board.posts.some((p) => p.agent === 'reviewer' && p.text.includes('qwen/rev-model')));

    // Post board message, hot-swap model, and kill via Sidecar handlers
    const postRes = handlers.postMessage({ swarm_id: 'sc-swarm', text: 'check #1' });
    assert.ok(postRes.seq >= 2);
    const swapRes = await handlers.postSetModel({ swarm_id: 'sc-swarm', name: 'reviewer', model: 'auto/arch-model', resume: false });
    assert.equal(swapRes.model, 'auto/arch-model');
    const killRes = handlers.postKillWorker({ swarm_id: 'sc-swarm', name: 'reviewer' });
    assert.equal(killRes.killed[0].name, 'reviewer');

    // Verify static assets load cleanly
    assert.match(handlers.readStatic('index.html'), /Magpie Swarm/);
    assert.match(handlers.readStatic('styles.css'), /--ms-bg/);
    assert.match(handlers.readStatic('app.js'), /\/api\/bootstrap/);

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

    const [htmlRes, cssRes, jsRes, bootRes] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/`),
      fetch(`http://127.0.0.1:${port}/styles.css`),
      fetch(`http://127.0.0.1:${port}/app.js`),
      fetch(`http://127.0.0.1:${port}/api/bootstrap`),
    ]);
    assert.equal(htmlRes.status, 200);
    assert.equal(cssRes.status, 200);
    assert.equal(jsRes.status, 200);
    assert.equal(bootRes.status, 200);

    const bootJson = await bootRes.json();
    assert.equal(bootJson.models[0].id, 'antigravity/inherit');
    assert.ok(bootJson.models.some((m) => m.id === 'auto/boot-model'));
  } finally {
    child.kill();
    await gateway.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
