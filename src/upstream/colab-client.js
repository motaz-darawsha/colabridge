import { setTimeout as sleep } from 'node:timers/promises';
import { UpstreamError, classifyUpstreamMessage, isRetryableCode } from '../errors.js';

class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active += 1;
  }

  release() {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

function parseRetryAfter(value) {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return undefined;
}

function extractText(result) {
  if (!Array.isArray(result?.content)) return '';
  return result.content
    .filter((part) => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
}

function parseSseMessages(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^\s/, ''));
    if (!dataLines.length) continue;
    const data = dataLines.join('\n');
    if (!data || data === '[DONE]') continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // Ignore keep-alive or non-JSON SSE frames.
    }
  }
  return messages;
}

export class ColabMcpClient {
  constructor({ url, getAccessToken, logger, timeoutMs = 30000, maxConcurrency = 8, fetchImpl = fetch }) {
    this.url = url;
    this.getAccessToken = getAccessToken;
    this.logger = logger;
    this.timeoutMs = timeoutMs;
    this.semaphore = new Semaphore(maxConcurrency);
    this.fetchImpl = fetchImpl;
    this.counter = 0;
    this.lastSuccessAt = null;
    this.lastError = null;
  }

  nextId() {
    this.counter = (this.counter + 1) % Number.MAX_SAFE_INTEGER;
    return `gw-${process.pid}-${this.counter}-${Math.random().toString(36).slice(2, 8)}`;
  }

  async rpc(method, params, { timeoutMs, correlationId, forceTokenRefresh = false } = {}) {
    await this.semaphore.acquire();
    try {
      return await this.#rpcOnce(method, params, {
        timeoutMs: timeoutMs ?? this.timeoutMs,
        correlationId,
        forceTokenRefresh,
      });
    } finally {
      this.semaphore.release();
    }
  }

  async #rpcOnce(method, params, { timeoutMs, correlationId, forceTokenRefresh }) {
    const id = this.nextId();
    const token = await this.getAccessToken({ forceRefresh: forceTokenRefresh });
    const payload = { jsonrpc: '2.0', id, method, params };
    let response;
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          'user-agent': 'colabridge/1.0.0',
          'x-request-id': correlationId || id,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const code = isTimeout ? 'DEADLINE_EXCEEDED_LOCAL' : 'UNAVAILABLE';
      const wrapped = new UpstreamError(
        code,
        isTimeout
          ? `Colab MCP request timed out after ${timeoutMs}ms (${method})`
          : `Cannot reach Colab MCP: ${error?.message || 'network error'}`,
        { retryable: true, httpStatus: isTimeout ? 504 : 502 },
      );
      this.lastError = { at: Date.now(), code, message: wrapped.message };
      throw wrapped;
    }

    if (response.status === 401 || response.status === 403) {
      const body = await safeText(response);
      const code = response.status === 401 ? 'UNAUTHENTICATED' : 'PERMISSION_DENIED';
      this.lastError = { at: Date.now(), code, message: body.slice(0, 300) };
      throw new UpstreamError(
        code,
        `Google rejected the access token (HTTP ${response.status}). ${body.slice(0, 300)}`,
        { httpStatus: response.status, retryable: false },
      );
    }

    if (response.status === 429) {
      const body = await safeText(response);
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      this.lastError = { at: Date.now(), code: 'RESOURCE_EXHAUSTED', message: body.slice(0, 300) };
      throw new UpstreamError('RESOURCE_EXHAUSTED', `Colab MCP rate limit: ${body.slice(0, 300)}`, {
        httpStatus: 429,
        retryable: true,
        retryAfterMs,
      });
    }

    if (!response.ok) {
      const body = await safeText(response);
      const code = classifyUpstreamMessage(`HTTP ${response.status} ${body}`);
      this.lastError = { at: Date.now(), code, message: body.slice(0, 300) };
      throw new UpstreamError(code, `Colab MCP HTTP ${response.status}: ${body.slice(0, 500)}`, {
        httpStatus: 502,
        retryable: isRetryableCode(code),
        retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
      });
    }

    const contentType = response.headers.get('content-type') || '';
    let messages;
    if (contentType.includes('text/event-stream')) {
      messages = parseSseMessages(await safeText(response));
    } else {
      const body = await safeText(response);
      try {
        messages = [JSON.parse(body)];
      } catch {
        throw new UpstreamError(
          'UPSTREAM_PROTOCOL_ERROR',
          `Colab MCP returned non-JSON response: ${body.slice(0, 200)}`,
          { httpStatus: 502 },
        );
      }
    }

    const message = messages.find((m) => String(m.id) === String(id)) || messages.find((m) => m.result || m.error);
    if (!message) {
      throw new UpstreamError('UPSTREAM_PROTOCOL_ERROR', 'Colab MCP response did not contain a JSON-RPC result', {
        httpStatus: 502,
      });
    }
    if (message.error) {
      const text = message.error.message || JSON.stringify(message.error);
      const code = classifyUpstreamMessage(text);
      throw new UpstreamError(code, text, {
        httpStatus: 502,
        retryable: isRetryableCode(code),
        details: { jsonrpc_code: message.error.code },
      });
    }

    this.lastSuccessAt = Date.now();
    this.lastError = null;
    return message.result;
  }

  /**
   * Calls a Colab MCP tool. Tool-level failures are returned (not thrown) so
   * callers can pass the original MCP result back to the client.
   */
  async callTool(name, args = {}, options = {}) {
    let result;
    try {
      result = await this.rpc('tools/call', { name, arguments: args }, options);
    } catch (error) {
      if (error instanceof UpstreamError && error.code === 'UNAUTHENTICATED') {
        // One forced refresh attempt: the stored token may have been revoked by
        // clock skew or an external refresh.
        try {
          result = await this.rpc('tools/call', { name, arguments: args }, { ...options, forceTokenRefresh: true });
        } catch (retryError) {
          throw retryError;
        }
      } else {
        throw error;
      }
    }

    if (result?.isError) {
      const message = extractText(result) || 'Colab MCP returned an unspecified tool error';
      const code = classifyUpstreamMessage(message);
      return { result, isError: true, code, message };
    }
    return { result, isError: false, code: 'OK', message: '' };
  }

  async withRetry(fn, { attempts = 3, baseMs = 300, maxMs = 8000, correlationId, operation } = {}) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await fn(attempt);
      } catch (error) {
        lastError = error;
        if (!error?.retryable || attempt === attempts) throw error;
        const backoff = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
        const jitter = Math.floor(Math.random() * Math.min(250, backoff / 2));
        const delay = error.retryAfterMs ?? backoff + jitter;
        this.logger.warn(
          {
            operation,
            attempt,
            attempts,
            code: error.code,
            retry_in_ms: delay,
            correlation_id: correlationId,
          },
          'retrying upstream operation',
        );
        await sleep(delay);
      }
    }
    throw lastError;
  }
}

async function safeText(response) {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

export { extractText, parseSseMessages, parseRetryAfter };
