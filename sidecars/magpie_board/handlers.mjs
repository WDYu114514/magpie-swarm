import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
 * Separating handlers from `sidecar_sdk` lets unit tests verify all endpoints directly.
 *
 * @param {{ client: import('../../server/magpie-client.mjs').MagpieClient, manager: import('../../server/swarm-manager.mjs').SwarmManager, staticDir: string }} deps
 */
export function createSidecarHandlers({ client, manager, staticDir }) {
  const readAsset = (filename) => fs.readFileSync(path.join(staticDir, filename), 'utf8');

  return {
    staticRoutes: [
      { path: '/', file: 'index.html', contentType: 'text/html; charset=utf-8' },
      { path: '/styles.css', file: 'styles.css', contentType: 'text/css; charset=utf-8' },
      { path: '/app.js', file: 'app.js', contentType: 'application/javascript; charset=utf-8' },
    ],

    readStatic(file) {
      return readAsset(file);
    },

    async getBootstrap() {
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
      const models = [...NATIVE_MODELS, ...gatewayModels];

      const quotas = Array.isArray(quotasRes?.data) ? quotasRes.data : [];

      return {
        gateway: client.baseUrl,
        hello: helloRes,
        gateway_error: helloRes?.error || modelsRes?.error || null,
        quotas_error: quotasRes?.error || null,
        models,
        quotas,
        presets: manager.getPresets(),
        swarms: manager.listSwarms(),
      };
    },

    getSwarms() {
      return { swarms: manager.listSwarms() };
    },

    getSwarm(data = {}) {
      const swarmId = String(data.swarm_id || '').trim();
      if (!swarmId) {
        throw new Error('swarm_id is required');
      }
      const since = Number.parseInt(data.since ?? 0, 10) || 0;
      return {
        status: manager.getStatus({ swarm_id: swarmId }),
        board: manager.readBoard({ swarm_id: swarmId, since, limit: 300 }),
      };
    },

    postPresets(data = {}) {
      const presets = manager.savePresets(data);
      return { presets };
    },

    postCreateSwarm(data = {}) {
      const payload = {
        swarm_id: data.swarm_id || undefined,
        title: data.title || undefined,
        cwd: resolveCwdInput(data.cwd),
      };
      return manager.createSwarm(payload);
    },

    async postAddWorker(data = {}) {
      const payload = {
        ...data,
        cwd: resolveCwdInput(data.cwd),
      };
      return manager.addWorker(payload);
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
