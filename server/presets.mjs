import fs from 'node:fs';
import path from 'node:path';

const ROLE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const VALID_WORKSPACES = new Set(['inherit', 'share', 'branch', 'worktree']);

export function createDefaultPresets() {
  return {
    default_model: '',
    default_reasoning_effort: '',
    roles: {
      worker: { model: '', reasoning_effort: '', mode: 'readwrite', workspace: 'inherit' },
      verifier: { model: '', reasoning_effort: '', mode: 'readonly', workspace: 'inherit' },
      narrator: { model: '', reasoning_effort: '', mode: 'readonly', workspace: 'inherit' },
      monitor: { model: '', reasoning_effort: '', mode: 'readonly', workspace: 'inherit' },
    },
  };
}

function normalizeRoleEntry(raw = {}) {
  const mode = raw.mode === 'readwrite' ? 'readwrite' : 'readonly';
  const rawWs = String(raw.workspace || 'inherit');
  const workspace = VALID_WORKSPACES.has(rawWs) ? rawWs : 'inherit';
  return {
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
    reasoning_effort: typeof raw.reasoning_effort === 'string' ? raw.reasoning_effort.trim() : '',
    mode,
    workspace,
  };
}

export function normalizePresets(raw = {}) {
  const defaults = createDefaultPresets();
  const next = {
    default_model: typeof raw.default_model === 'string' ? raw.default_model.trim() : defaults.default_model,
    default_reasoning_effort:
      typeof raw.default_reasoning_effort === 'string'
        ? raw.default_reasoning_effort.trim()
        : defaults.default_reasoning_effort,
    roles: {},
  };

  const sourceRoles = raw.roles && typeof raw.roles === 'object' ? raw.roles : defaults.roles;
  for (const [roleKey, entry] of Object.entries(sourceRoles)) {
    const cleanKey = String(roleKey || '').trim().toLowerCase();
    if (!ROLE_NAME_RE.test(cleanKey)) {
      throw new Error(`Invalid preset role name "${roleKey}": must match ^[a-z0-9][a-z0-9_-]{0,23}$`);
    }
    if (entry && entry.mode !== undefined && entry.mode !== 'readonly' && entry.mode !== 'readwrite') {
      throw new Error(`Invalid preset mode "${entry.mode}" for role "${cleanKey}"`);
    }
    if (entry && entry.workspace !== undefined && !VALID_WORKSPACES.has(entry.workspace)) {
      throw new Error(`Invalid preset workspace "${entry.workspace}" for role "${cleanKey}"`);
    }
    next.roles[cleanKey] = normalizeRoleEntry(entry);
  }
  return next;
}

export function presetsFilePath(stateDir) {
  return path.join(path.resolve(stateDir), 'presets.json');
}

/**
 * Read saved model & role presets from `<stateDir>/presets.json`.
 */
export function readPresets(stateDir) {
  const file = presetsFilePath(stateDir);
  if (!fs.existsSync(file)) {
    return createDefaultPresets();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return normalizePresets(parsed);
  } catch {
    return createDefaultPresets();
  }
}

/**
 * Validate and persist presets to `<stateDir>/presets.json`.
 */
export function writePresets(stateDir, nextPresets) {
  const normalized = normalizePresets(nextPresets);
  const file = presetsFilePath(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(normalized, null, 2), 'utf8');
  return normalized;
}

/**
 * Resolve effective model, reasoning_effort, mode, and workspace for a role/worker.
 */
export function resolvePresetForRole(presets, roleName) {
  const normalized = presets || createDefaultPresets();
  const key = String(roleName || '').trim().toLowerCase();
  const roleEntry = key && normalized.roles ? normalized.roles[key] : null;
  const fallbackWorker = normalized.roles?.worker || null;
  const model = (roleEntry && roleEntry.model) || normalized.default_model || '';
  const reasoning_effort =
    (roleEntry && roleEntry.reasoning_effort) || normalized.default_reasoning_effort || '';
  const defaultMode =
    key === 'narrator' || key === 'monitor' || key === 'verifier' || key === 'reviewer'
      ? 'readonly'
      : fallbackWorker?.mode || 'readwrite';
  return {
    model,
    reasoning_effort,
    mode: roleEntry?.mode || defaultMode,
    workspace: roleEntry?.workspace || 'inherit',
  };
}
