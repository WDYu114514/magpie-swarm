/**
 * Bee sticker avatars for swarm members, assigned by function (role + name keywords).
 * Asset files live in `sidecars/magpie_board/avatars/<key>.png` (full sticker)
 * and `<key>-avatar.png` (round head crop).
 */

export const AVATARS = [
  { key: 'noted', label: 'NOTED', zh: '统筹记录', use: 'coordinator' },
  { key: 'spill', label: 'SPILL', zh: '旁白播报', use: 'narrator' },
  { key: 'no-thoughts', label: 'NO THOUGHTS', zh: '盯梢巡检', use: 'monitor' },
  { key: 'nope', label: 'NOPE', zh: '审查验收', use: 'verifier / review / test' },
  { key: 'processing', label: 'PROCESSING', zh: '调研分析', use: 'research / search / analyze' },
  { key: 'im-fine', label: "I'M FINE", zh: '排错修复', use: 'debug / fix / patch' },
  { key: 'obsessed', label: 'OBSESSED', zh: '写作编辑', use: 'writer / editor / docs' },
  { key: 'love', label: 'LOVE', zh: '设计美化', use: 'design / ui / ux' },
  { key: 'small-win', label: 'SMALL WIN', zh: '构建集成', use: 'build / setup / integrate' },
  { key: 'same', label: 'SAME', zh: '协助帮手', use: 'helper' },
  { key: 'dizzy', label: 'DIZZY', zh: '出错状态', use: 'state: error' },
  { key: 'sleepy', label: 'ZZZ', zh: '已终止/休眠', use: 'state: killed' },
];

export const AVATAR_KEYS = new Set(AVATARS.map((a) => a.key));

const KEYWORD_RULES = [
  ['nope', /^(review|verif|audit|check|qa|test|lint|critic|judge|inspect|valid)/],
  ['im-fine', /^(debug|fix|bug|hotfix|patch|repair|triage|rescue)/],
  ['processing', /^(research|search|explor|investig|analy|survey|scout|lit|study|data|scan)/],
  ['obsessed', /^(writ|editor|edit|doc|content|copy|report|paper|draft|translat|summar|guide)/],
  ['love', /^(design|ui|ux|art|style|frontend|visual|css|brand)/],
  ['small-win', /^(build|integrat|setup|deploy|release|architect|infra|ops|implement|dev|code|backend|api|engineer|migrat)/],
];

const FALLBACK_POOL = ['processing', 'small-win', 'obsessed', 'same'];

function hashName(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h;
}

/**
 * Resolve a member's function avatar key.
 * @param {{ name: string, role?: string, avatar?: string, added_by?: string }} member
 */
export function resolveAvatar(member = {}) {
  if (member.avatar && AVATAR_KEYS.has(member.avatar)) return member.avatar;
  const role = String(member.role || '').toLowerCase();
  const name = String(member.name || '').toLowerCase();
  if (role === 'coordinator' || name === 'coordinator') return 'noted';
  if (role === 'narrator') return 'spill';
  if (role === 'monitor') return 'no-thoughts';
  if (role === 'verifier') return 'nope';

  const tokens = name.split(/[-_\d]+/).filter(Boolean);
  for (const [key, re] of KEYWORD_RULES) {
    if (tokens.some((t) => re.test(t))) return key;
  }
  if (member.added_by && member.added_by !== 'coordinator') return 'same';
  return FALLBACK_POOL[hashName(name) % FALLBACK_POOL.length];
}

/**
 * Optional state badge avatar (error -> dizzy, killed -> sleepy).
 */
export function resolveStateAvatar(member = {}) {
  if (member.state === 'killed' || member.killed) return 'sleepy';
  if (member.state === 'error') return 'dizzy';
  return null;
}

export function normalizeAvatarInput(value) {
  if (value === undefined || value === null || value === '') return null;
  const key = String(value).trim().toLowerCase();
  if (!AVATAR_KEYS.has(key)) {
    throw new Error(`Unknown avatar "${value}". Available: ${[...AVATAR_KEYS].join(', ')}`);
  }
  return key;
}
