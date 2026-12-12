import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AVATARS } from '../../server/avatars.mjs';
import { NATIVE_MODELS, isNativeModel } from '../../server/native-models.mjs';

function resolveCwdInput(rawCwd) {
  if (!rawCwd || typeof rawCwd !== 'string') return undefined;
  const trimmed = rawCwd.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('file://')) {
    return fileURLToPath(trimmed);
  }
  return trimmed;
}

function findAppBrowser() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ]
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['google-chrome', 'chromium', 'microsoft-edge'];
  return candidates.find((p) => (path.isAbsolute(p) ? fs.existsSync(p) : false)) || null;
}

/**
 * Create pure route handlers for the Magpie Swarm sidecar HTTP API and static assets.
 */
export function createSidecarHandlers({ client, manager, staticDir, getServerInfo }) {
  const readAsset = (filename) => fs.readFileSync(path.join(staticDir, filename), 'utf8');

  return {
    staticRoutes: [
      { path: '/', file: 'index.html', contentType: 'text/html; charset=utf-8' },
      { path: '/mini', file: 'mini.html', contentType: 'text/html; charset=utf-8' },
      { path: '/mini.js', file: 'mini.js', contentType: 'application/javascript; charset=utf-8' },
      { path: '/styles.css', file: 'styles.css', contentType: 'text/css; charset=utf-8' },
      { path: '/app.js', file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
    ],

    readStatic(file) {
      return readAsset(file);
    },

    avatarRoutes: [
      ...AVATARS.flatMap((a) => [
        { path: `/avatars/${a.key}.png`, file: `${a.key}.png`, contentType: 'image/png' },
        { path: `/avatars/${a.key}-avatar.png`, file: `${a.key}-avatar.png`, contentType: 'image/png' },
      ]),
      { path: '/avatars/mascot-idle.png', file: 'mascot-idle.png', contentType: 'image/png' },
      { path: '/avatars/mascot-working.png', file: 'mascot-working.png', contentType: 'image/png' },
      { path: '/avatars/mascot-done.png', file: 'mascot-done.png', contentType: 'image/png' },
      { path: '/avatars/mascot-error.png', file: 'mascot-error.png', contentType: 'image/png' },
      { path: '/avatars/honeycomb-bg.jpg', file: 'honeycomb-bg.jpg', contentType: 'image/jpeg' },
    ],

    readAvatar(file) {
      return fs.readFileSync(path.join(staticDir, 'avatars', path.basename(file)));
    },

    async getBootstrap(data = {}) {
      const conversationId = String(data.conversation_id || data.conversationId || '').trim();
      const [helloRes, modelsRes, quotasRes] = await Promise.all([
        client.getHello().catch((err) => ({ error: err.message })),
        client.listModels().catch((err) => ({ error: err.message, data: [] })),
        client.getQuotas({ kept: true }).catch((err) => ({ error: err.message, data: [] })),
      ]);

      const gatewayModels = Array.isArray(modelsRes?.data)
        ? modelsRes.data.map((m) => ({
            id: m.id,
            owned_by: m.owned_by,
            display_name: m.display_name || m.id,
            native: false,
            reasoning: Boolean(m.reasoning),
            reasoning_levels: Array.isArray(m.reasoning_levels) ? m.reasoning_levels : [],
            context_window: m.context_window || null,
            max_output_tokens: m.max_output_tokens || null,
          }))
        : [];

      const filteredSwarms = manager.listSwarms({ conversation_id: conversationId || undefined });
      const totalSwarms = conversationId ? manager.listSwarms().length : filteredSwarms.length;
      return {
        gateway: client.baseUrl,
        hello: helloRes,
        gateway_error: helloRes?.error || modelsRes?.error || null,
        quotas_error: quotasRes?.error || null,
        models: [...NATIVE_MODELS, ...gatewayModels],
        quotas: Array.isArray(quotasRes?.data) ? quotasRes.data : [],
        presets: manager.getPresets(),
        avatars: AVATARS,
        conversation_id: conversationId || null,
        total_swarms: totalSwarms,
        swarms: filteredSwarms,
      };
    },

    getSwarms(data = {}) {
      const conversationId = String(data.conversation_id || data.conversationId || '').trim();
      const filteredSwarms = manager.listSwarms({ conversation_id: conversationId || undefined });
      const totalSwarms = conversationId ? manager.listSwarms().length : filteredSwarms.length;
      return {
        conversation_id: conversationId || null,
        total_swarms: totalSwarms,
        swarms: filteredSwarms,
      };
    },

    postPopoutDot(data = {}) {
      const info = typeof getServerInfo === 'function' ? getServerInfo() : {};
      const port = Number(info.port || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0);
      if (!port) {
        throw new Error('Sidecar web port is unavailable');
      }
      const token = String(info.token || process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
      const conversationId = String(data.conversation_id || data.conversationId || '').trim();
      const params = new URLSearchParams();
      if (conversationId) params.set('conversationId', conversationId);
      if (token) params.set('token', token);
      const qs = params.toString();
      const url = `http://127.0.0.1:${port}/mini${qs ? `?${qs}` : ''}`;

      const browser = findAppBrowser();
      if (!browser) {
        return { launched: false, url };
      }
      const profileDir = path.join(manager.stateDir, '_mini_profile');
      fs.mkdirSync(profileDir, { recursive: true });
      const child = spawn(
        browser,
        [
          `--app=${url}`,
          '--window-size=350,255',
          `--user-data-dir=${profileDir}`,
          '--no-first-run',
          '--no-default-browser-check',
        ],
        { detached: true, stdio: 'ignore', windowsHide: false },
      );
      child.unref();
      return { launched: true, url };
    },

    getSwarm(data = {}) {
      const swarmId = String(data.swarm_id || '').trim();
      if (!swarmId) {
        throw new Error('swarm_id is required');
      }
      const since = Number.parseInt(data.since ?? 0, 10) || 0;
      return manager.getSnapshot(swarmId, { since });
    },

    getSwarmRaw(data = {}) {
      const swarmId = String(data.swarm_id || '').trim();
      if (!swarmId) {
        throw new Error('swarm_id is required');
      }
      return {
        swarm_id: swarmId,
        raw: manager.readRawFiles(swarmId),
      };
    },

    postPresets(data = {}) {
      const presets = manager.savePresets(data);
      return { presets };
    },

    postCreateSwarm(data = {}) {
      const conversationId = String(data.conversation_id || data.conversationId || '').trim();
      return manager.createSwarm({
        swarm_id: data.swarm_id || undefined,
        title: data.title || undefined,
        cwd: resolveCwdInput(data.cwd),
        conversation_id: conversationId || undefined,
      });
    },

    postSetTitle(data = {}) {
      return manager.setTitle(data);
    },

    postChannel(data = {}) {
      return manager.manageChannel(data);
    },

    postFeedback(data = {}) {
      const swarmId = String(data.swarm_id || '').trim();
      const text = String(data.text || '').trim();
      if (!swarmId || !text) {
        throw new Error('swarm_id and text are required');
      }
      const prefix = data.is_default ? '@narrator user feedback (default):' : '@narrator user feedback:';
      return manager.postMessage({
        swarm_id: swarmId,
        text: `${prefix} ${text}`,
        from: 'coordinator',
        channel: 'main',
      });
    },

    async postAddWorker(data = {}) {
      return manager.addWorker({
        ...data,
        cwd: resolveCwdInput(data.cwd),
      });
    },

    postMessage(data = {}) {
      return manager.postMessage(data);
    },

    async postSetModel(data = {}) {
      const swarmId = String(data.swarm_id || '').trim();
      const workerName = String(data.name || '').trim().toLowerCase();
      const nextModel = String(data.model || '').trim();
      if (swarmId && workerName) {
        const status = manager.getStatus({ swarm_id: swarmId });
        const member = status.members.find((m) => m.name === workerName);
        if (member) {
          const isWorkerNative = member.backend === 'antigravity' || isNativeModel(member.model);
          const isNextNative = isNativeModel(nextModel);
          if (isWorkerNative !== isNextNative) {
            throw new Error(
              isWorkerNative
                ? 'Antigravity 原生会话 Worker 不能直接热切换到 Magpie 网关模型，请新建 Magpie Worker。'
                : 'Magpie 网关 Worker 不能热切换到 Antigravity 原生模型，请新建 Antigravity 原生 Worker。',
            );
          }
        }
      }
      return manager.setModel(data);
    },

    postKillWorker(data = {}) {
      return manager.killWorker(data);
    },
  };
}
