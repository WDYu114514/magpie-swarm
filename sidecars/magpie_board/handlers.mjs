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

/**
 * Create pure route handlers for the Magpie Swarm sidecar HTTP API and static assets.
 */
export function createSidecarHandlers({ client, manager, staticDir }) {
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

    avatarRoutes: AVATARS.flatMap((a) => [
      { path: `/avatars/${a.key}.png`, file: `${a.key}.png` },
      { path: `/avatars/${a.key}-avatar.png`, file: `${a.key}-avatar.png` },
    ]),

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
        swarms: manager.listSwarms({ conversation_id: conversationId || undefined }),
      };
    },

    getSwarms(data = {}) {
      const conversationId = String(data.conversation_id || data.conversationId || '').trim();
      return {
        conversation_id: conversationId || null,
        swarms: manager.listSwarms({ conversation_id: conversationId || undefined }),
      };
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
