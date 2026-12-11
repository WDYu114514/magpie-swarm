import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3425';

/**
 * Normalize a gateway URL by stripping trailing slashes and trailing `/v1`.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeBaseUrl(rawUrl) {
  let url = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (url.endsWith('/v1')) {
    url = url.slice(0, -3);
  }
  return url.replace(/\/+$/, '');
}

/**
 * Resolve the local Magpie gateway base URL from env, gateway.json, or default.
 * @returns {string}
 */
export function resolveMagpieBaseUrl() {
  if (process.env.MAGPIE_BASE_URL && process.env.MAGPIE_BASE_URL.trim()) {
    return normalizeBaseUrl(process.env.MAGPIE_BASE_URL);
  }
  const gatewayFile = path.join(os.homedir(), '.config', 'magpie', 'gateway.json');
  try {
    if (fs.existsSync(gatewayFile)) {
      const parsed = JSON.parse(fs.readFileSync(gatewayFile, 'utf8'));
      if (parsed && typeof parsed.url === 'string' && parsed.url.trim()) {
        return normalizeBaseUrl(parsed.url);
      }
    }
  } catch {
    // Fall back to default URL if gateway.json is unreadable or malformed
  }
  return DEFAULT_GATEWAY_URL;
}

/**
 * Determine whether an HTTP error from Magpie/upstream represents quota or rate-limit exhaustion.
 * @param {number} status
 * @param {any} data
 * @param {string} message
 * @returns {boolean}
 */
export function isQuotaErrorResponse(status, data, message = '') {
  if (status === 429) return true;
  const code = String(data?.error?.code || data?.code || '').toLowerCase();
  const type = String(data?.error?.type || data?.type || '').toLowerCase();
  const combined = `${code} ${type} ${message}`.toLowerCase();
  return (
    combined.includes('quota') ||
    combined.includes('rate_limit') ||
    combined.includes('rate limit') ||
    combined.includes('resource_exhausted') ||
    combined.includes('too many requests') ||
    combined.includes('insufficient_balance') ||
    combined.includes('window_held')
  );
}

/**
 * HTTP client for the local Magpie gateway.
 */
export class MagpieClient {
  /**
   * @param {{ baseUrl?: string, apiKey?: string, fetchImpl?: typeof fetch }} [options]
   */
  constructor(options = {}) {
    this.baseUrl = options.baseUrl ? normalizeBaseUrl(options.baseUrl) : resolveMagpieBaseUrl();
    this.apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.MAGPIE_API_KEY || '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
  }

  _headers(extra = {}) {
    const headers = { ...extra };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  async _requestJson(routePath, { method = 'GET', body, headers = {}, signal, timeoutMs = 30000 } = {}) {
    const url = `${this.baseUrl}${routePath}`;
    const reqHeaders = this._headers(headers);
    let initBody;
    if (body !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      initBody = JSON.stringify(body);
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    const combinedSignal = signal
      ? AbortSignal.any([signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      const res = await this.fetchImpl(url, {
        method,
        headers: reqHeaders,
        body: initBody,
        signal: combinedSignal,
      });

      const rawText = await res.text();
      let data = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText);
        } catch {
          data = { raw: rawText };
        }
      }

      if (!res.ok) {
        const msg =
          data?.error?.message ||
          data?.message ||
          (typeof data?.raw === 'string' ? data.raw.slice(0, 400) : '') ||
          `HTTP ${res.status}`;
        const err = new Error(`Magpie API ${method} ${routePath} failed (${res.status}): ${msg}`);
        err.status = res.status;
        err.data = data;
        err.isQuotaError = isQuotaErrorResponse(res.status, data, msg);
        throw err;
      }

      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  /** @returns {Promise<object>} */
  async getHello(signal) {
    return this._requestJson('/api/hello', { signal, timeoutMs: 5000 });
  }

  /**
   * Fetch available models from `/v1/models`.
   * @param {{ kind?: string, signal?: AbortSignal }} [options]
   */
  async listModels({ kind, signal } = {}) {
    const query = kind ? `?kind=${encodeURIComponent(kind)}` : '';
    return this._requestJson(`/v1/models${query}`, { signal, timeoutMs: 10000 });
  }

  /**
   * Fetch provider quotas from `/v1/magpie/quotas`.
   * @param {{ kept?: boolean, signal?: AbortSignal }} [options]
   */
  async getQuotas({ kept = true, signal } = {}) {
    const query = kept ? '?kept=1' : '';
    return this._requestJson(`/v1/magpie/quotas${query}`, { signal, timeoutMs: kept ? 8000 : 18000 });
  }

  /**
   * Fetch latest routing info for a session ID.
   * @param {string} sessionId
   * @param {AbortSignal} [signal]
   */
  async getRoute(sessionId, signal) {
    if (!sessionId) return null;
    const query = `?session=${encodeURIComponent(sessionId)}`;
    return this._requestJson(`/v1/magpie/route${query}`, { signal, timeoutMs: 5000 });
  }

  /**
   * Send a chat completion request to `/v1/chat/completions`.
   */
  async chatCompletions({
    model,
    messages,
    tools,
    tool_choice,
    reasoning_effort,
    sessionId,
    signal,
    temperature,
    max_tokens,
    timeoutMs = 180000,
  }) {
    const payload = {
      model,
      messages,
      stream: false,
    };
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
      if (tool_choice !== undefined) payload.tool_choice = tool_choice;
    }
    if (reasoning_effort) payload.reasoning_effort = reasoning_effort;
    if (temperature !== undefined) payload.temperature = temperature;
    if (max_tokens !== undefined) payload.max_tokens = max_tokens;

    const headers = {};
    if (sessionId) {
      headers['X-Magpie-Session'] = sessionId;
    }

    return this._requestJson('/v1/chat/completions', {
      method: 'POST',
      body: payload,
      headers,
      signal,
      timeoutMs,
    });
  }
}
