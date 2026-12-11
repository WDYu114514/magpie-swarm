export const NATIVE_MODEL_PREFIX = 'antigravity/';

export const NATIVE_MODELS = [
  {
    id: 'antigravity/inherit',
    owned_by: 'antigravity',
    display_name: 'Antigravity Gemini (继承当前模型)',
    native: true,
    native_tier: 'inherit',
    reasoning: true,
    reasoning_levels: [],
  },
  {
    id: 'antigravity/pro',
    owned_by: 'antigravity',
    display_name: 'Antigravity Gemini (Pro 档位)',
    native: true,
    native_tier: 'pro',
    reasoning: true,
    reasoning_levels: [],
  },
  {
    id: 'antigravity/flash',
    owned_by: 'antigravity',
    display_name: 'Antigravity Gemini (Flash 档位)',
    native: true,
    native_tier: 'flash',
    reasoning: true,
    reasoning_levels: [],
  },
  {
    id: 'antigravity/flash_lite',
    owned_by: 'antigravity',
    display_name: 'Antigravity Gemini (Flash Lite 档位)',
    native: true,
    native_tier: 'flash_lite',
    reasoning: false,
    reasoning_levels: [],
  },
];

/**
 * Return true if the model ID targets Antigravity's built-in Gemini backend.
 * @param {string} modelId
 * @returns {boolean}
 */
export function isNativeModel(modelId) {
  return String(modelId || '').trim().toLowerCase().startsWith(NATIVE_MODEL_PREFIX);
}

/**
 * Extract the Antigravity native tier or model suffix from an `antigravity/*` ID.
 * @param {string} modelId
 * @returns {string}
 */
export function parseNativeModelTier(modelId) {
  const raw = String(modelId || '').trim();
  const suffix = raw.slice(NATIVE_MODEL_PREFIX.length).trim();
  return suffix || 'inherit';
}
