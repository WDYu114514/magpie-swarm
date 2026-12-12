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

const TRANSIENT_HTTP_STATUSES = new Set([408, 500, 502, 503, 504, 520, 522, 524]);
const TRANSIENT_MSG_RE = /\b(eof|econnreset|etimedout|epipe|socket|fetch failed|premature|terminated|other side closed|stalled)\b/i;

/**
 * Determine whether an error represents a transient network/upstream glitch worth retrying.
 * Quota errors and caller-initiated aborts are never retried.
 * @param {any} err
 * @returns {boolean}
 */
export function isTransientError(err) {
  if (!err || err.isQuotaError || err.abortedByCaller) return false;
  if (err.isTransient === true) return true;
  if (typeof err.status === 'number' && TRANSIENT_HTTP_STATUSES.has(err.status)) return true;
  const msg = String(err?.message || err || '');
  return TRANSIENT_MSG_RE.test(msg);
}

function sleepWithSignal(ms, signal) {
  if (signal?.aborted) {
    const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted'));
    reason.abortedByCaller = true;
    return Promise.reject(reason);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted'));
      reason.abortedByCaller = true;
      reject(reason);
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function parseSseChatCompletion(res, { model, resetIdleTimer }) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let id = null;
  let resolvedModel = model || null;
  let content = '';
  let finishReason = null;
  let usage = null;
  let sawEvent = false;
  let sawDone = false;
  const toolCallsByIndex = new Map();

  const processLine = (rawLine) => {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith(':')) return;
    if (!line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      sawEvent = true;
      sawDone = true;
      return;
    }

    let chunk;
    try {
      chunk = JSON.parse(dataStr);
    } catch {
      return;
    }
    sawEvent = true;

    if (chunk?.error) {
      const msg =
        chunk.error?.message ||
        (typeof chunk.error === 'string' ? chunk.error : JSON.stringify(chunk.error));
      const status = Number(chunk.error?.status || chunk.status || res.status || 502);
      const err = new Error(`Magpie API POST /v1/chat/completions stream error (${status}): ${msg}`);
      err.status = status;
      err.data = chunk;
      err.isQuotaError = isQuotaErrorResponse(status, chunk, msg);
      throw err;
    }

    if (chunk?.id) id = chunk.id;
    if (chunk?.model) resolvedModel = chunk.model;
    if (chunk?.usage) usage = chunk.usage;

    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta || choice.message || {};
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content;
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc?.index) ? tc.index : toolCallsByIndex.size;
        let entry = toolCallsByIndex.get(idx);
        if (!entry) {
          entry = {
            id: tc?.id || `call_${idx}`,
            type: tc?.type || 'function',
            function: { name: '', arguments: '' },
          };
          toolCallsByIndex.set(idx, entry);
        }
        if (tc?.id) entry.id = tc.id;
        if (tc?.type) entry.type = tc.type;
        if (tc?.function?.name) entry.function.name += tc.function.name;
        if (typeof tc?.function?.arguments === 'string') {
          entry.function.arguments += tc.function.arguments;
        }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    resetIdleTimer();
    buffer += decoder.decode(value, { stream: true });
    let nlIdx;
    while ((nlIdx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      processLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const tailLine of buffer.split(/\r?\n/)) {
      processLine(tailLine);
    }
  }

  if (!sawEvent) {
    const err = new Error('Upstream closed stream prematurely (empty SSE response)');
    err.isTransient = true;
    throw err;
  }
  if (!sawDone && !finishReason) {
    const err = new Error('Upstream closed SSE stream prematurely without [DONE] or finish_reason');
    err.isTransient = true;
    throw err;
  }

  const toolCalls = Array.from(toolCallsByIndex.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc);

  const message = {
    role: 'assistant',
    content: content.length > 0 ? content : toolCalls.length > 0 ? null : '',
  };
  if (toolCalls.length > 0) {
    message.tool_calls = toolCalls;
  }

  const completion = {
    id,
    object: 'chat.completion',
    model: resolvedModel || model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: finishReason || (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      },
    ],
  };
  if (usage) completion.usage = usage;
  return completion;
}

/**
 * HTTP client for the local Magpie gateway.
 */
export class MagpieClient {
  /**
   * @param {{ baseUrl?: string, apiKey?: string, fetchImpl?: typeof fetch, retryDelayMs?: number }} [options]
   */
  constructor(options = {}) {
    this.baseUrl = options.baseUrl ? normalizeBaseUrl(options.baseUrl) : resolveMagpieBaseUrl();
    this.apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.MAGPIE_API_KEY || '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.defaultRetryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : 1500;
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
   * Uses SSE streaming + idle inactivity timeout by default, with automatic retries on transient upstream errors.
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
    stream = true,
    idleTimeoutMs = 90_000,
    timeoutMs = 600_000,
    maxRetries = 2,
    retryDelayMs = this.defaultRetryDelayMs,
  }) {
    const payload = {
      model,
      messages,
      stream: Boolean(stream),
    };
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
      if (tool_choice !== undefined) payload.tool_choice = tool_choice;
    }
    if (reasoning_effort) payload.reasoning_effort = reasoning_effort;
    if (temperature !== undefined) payload.temperature = temperature;
    if (max_tokens !== undefined) payload.max_tokens = max_tokens;

    const headers = { 'Content-Type': 'application/json' };
    if (payload.stream) {
      headers.Accept = 'text/event-stream, application/json';
    }
    if (sessionId) {
      headers['X-Magpie-Session'] = sessionId;
    }

    const url = `${this.baseUrl}/v1/chat/completions`;
    const reqHeaders = this._headers(headers);
    const reqBody = JSON.stringify(payload);

    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal?.aborted) {
        const reason = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason || 'Aborted'));
        reason.abortedByCaller = true;
        throw reason;
      }

      const attemptController = new AbortController();
      const combinedSignal = signal
        ? AbortSignal.any([signal, attemptController.signal])
        : attemptController.signal;

      let totalTimer = null;
      let idleTimer = null;
      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (idleTimeoutMs > 0) {
          idleTimer = setTimeout(() => {
            const err = new Error(`Request stalled with no data for ${idleTimeoutMs}ms`);
            err.isTransient = true;
            attemptController.abort(err);
          }, idleTimeoutMs);
        }
      };

      if (timeoutMs > 0) {
        totalTimer = setTimeout(() => {
          attemptController.abort(new Error(`Request timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      resetIdleTimer();

      try {
        const res = await this.fetchImpl(url, {
          method: 'POST',
          headers: reqHeaders,
          body: reqBody,
          signal: combinedSignal,
        });
        resetIdleTimer();

        if (!res.ok) {
          const rawText = await res.text();
          let data = null;
          if (rawText) {
            try {
              data = JSON.parse(rawText);
            } catch {
              data = { raw: rawText };
            }
          }
          const msg =
            data?.error?.message ||
            data?.message ||
            (typeof data?.raw === 'string' ? data.raw.slice(0, 400) : '') ||
            `HTTP ${res.status}`;
          const err = new Error(`Magpie API POST /v1/chat/completions failed (${res.status}): ${msg}`);
          err.status = res.status;
          err.data = data;
          err.isQuotaError = isQuotaErrorResponse(res.status, data, msg);
          throw err;
        }

        const ct = String(res.headers?.get?.('content-type') || '').toLowerCase();
        if (ct.includes('text/event-stream') && res.body) {
          return await parseSseChatCompletion(res, { model, resetIdleTimer });
        }

        const rawText = await res.text();
        let data = null;
        if (rawText) {
          try {
            data = JSON.parse(rawText);
          } catch {
            data = { raw: rawText };
          }
        }
        return data;
      } catch (err) {
        lastErr = err;
        if (signal?.aborted) {
          if (err && typeof err === 'object') err.abortedByCaller = true;
          throw err;
        }
        if (attempt < maxRetries && isTransientError(err)) {
          await sleepWithSignal(retryDelayMs * (attempt + 1), signal);
          continue;
        }
        throw err;
      } finally {
        if (totalTimer) clearTimeout(totalTimer);
        if (idleTimer) clearTimeout(idleTimer);
      }
    }

    throw lastErr;
  }
}
