import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { MagpieClient } from '../../server/magpie-client.mjs';
import { SwarmManager } from '../../server/swarm-manager.mjs';
import { createSidecarHandlers } from './handlers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();
const client = new MagpieClient();
const manager = new SwarmManager({
  client,
  nativeLauncher: async ({ name, tier, brief, cwd, role, mode }) => {
    const nativeModel = tier === 'inherit' ? 'pro' : tier;
    const prompt = [
      `You are swarm worker "${name}" (role: ${role}, mode: ${mode}).`,
      `Workspace: ${cwd}`,
      '',
      brief,
    ].join('\n');
    const res = app.startConversation(prompt, { model: nativeModel });
    const conversationId =
      res?.conversationId ||
      res?.conversation_id ||
      res?.cascadeId ||
      res?.response?.conversationId ||
      res?.response?.cascadeId ||
      null;
    return { conversation_id: conversationId };
  },
});
let actualPort = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '0', 10) || 0;
const handlers = createSidecarHandlers({
  client,
  manager,
  staticDir: __dirname,
  getServerInfo: () => ({
    port: actualPort,
    token: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  }),
});

for (const route of handlers.staticRoutes) {
  if (route.path === '/') {
    app.page('/', () => handlers.readStatic(route.file));
  } else {
    app.api(
      route.path,
      () => new Response(handlers.readStatic(route.file), { contentType: route.contentType }),
      'GET',
    );
  }
}

app.api('/api/bootstrap', (data) => handlers.getBootstrap(data), 'GET');
for (const route of handlers.avatarRoutes) {
  app.api(
    route.path,
    () =>
      new Response(handlers.readAvatar(route.file), {
        contentType: route.contentType || 'image/png',
        headers: { 'Cache-Control': 'public, max-age=86400' },
      }),
    'GET',
  );
}
app.api('/api/swarms', (data) => handlers.getSwarms(data), 'GET');
app.api('/api/swarm', (data) => handlers.getSwarm(data), 'GET');
app.api('/api/swarm/raw', (data) => handlers.getSwarmRaw(data), 'GET');
app.api('/api/presets', (data) => handlers.postPresets(data), 'POST');
app.api('/api/swarms/create', (data) => handlers.postCreateSwarm(data), 'POST');
app.api('/api/swarms/title', (data) => handlers.postSetTitle(data), 'POST');
app.api('/api/swarms/channel', (data) => handlers.postChannel(data), 'POST');
app.api('/api/swarms/feedback', (data) => handlers.postFeedback(data), 'POST');
app.api('/api/swarms/add', (data) => handlers.postAddWorker(data), 'POST');
app.api('/api/swarms/post', (data) => handlers.postMessage(data), 'POST');
app.api('/api/swarms/model', (data) => handlers.postSetModel(data), 'POST');
app.api('/api/swarms/kill', (data) => handlers.postKillWorker(data), 'POST');
app.api('/api/dot/popout', (data) => handlers.postPopoutDot(data), 'POST');

const onSignal = () => {
  manager.shutdown();
  app.close().finally(() => process.exit(0));
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);

app.run().then((srv) => {
  const addr = srv?.address?.();
  if (addr && typeof addr === 'object' && addr.port) {
    actualPort = addr.port;
  }
});
