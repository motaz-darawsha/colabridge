import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDatabase } from '../src/db.js';
import { ColabMcpClient } from '../src/upstream/colab-client.js';
import { RuntimeManager } from '../src/runtime/manager.js';
import { FileTransfer } from '../src/runtime/files.js';
import { createHttpApp } from '../src/mcp/http.js';

export const TEST_TOKEN = 'test-mistral-token-0123456789abcdef0123456789abcdef';
export const TEST_ADMIN = 'test-admin-token-0123456789abcdef0123456789abcdef';
export const TEST_KEY = crypto.randomBytes(32);

export function baseEnv(overrides = {}) {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: '18788',
    PUBLIC_BASE_URL: 'http://127.0.0.1:18788',
    TRUST_PROXY: 'false',
    REQUIRE_HTTPS: 'false',
    ALLOWED_HOSTS: 'localhost,127.0.0.1',
    ALLOWED_ORIGINS: 'chat.mistral.ai',
    MISTRAL_BEARER_TOKENS: TEST_TOKEN,
    ADMIN_TOKEN: TEST_ADMIN,
    CREDENTIAL_ENCRYPTION_KEY: TEST_KEY.toString('base64'),
    GOOGLE_REDIRECT_URI: 'http://127.0.0.1:18788/oauth/google/callback',
    COLAB_MCP_URL: 'http://127.0.0.1:1/mcp',
    ALLOW_INSECURE_LOCAL_PROXY: 'true',
    COLAB_EXECUTE_WAIT_SECONDS: '2',
    COLAB_CREATE_WAIT_SECONDS: '5',
    UPLOAD_CHUNK_BYTES: '1024',
    LOG_LEVEL: 'silent',
    ...overrides,
  };
}

export async function createGateway({ upstreamUrl, overrides = {}, dbPath, transferRoot, googleAuth } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-gw-test-'));
  const env = baseEnv({
    COLAB_MCP_URL: upstreamUrl,
    DB_PATH: dbPath || path.join(dir, 'state.db'),
    TRANSFER_ROOT: transferRoot || path.join(dir, 'transfers'),
    ...overrides,
  });
  const config = loadConfig(env);
  fs.mkdirSync(config.transferRoot, { recursive: true });
  const logger = createLogger({ level: 'silent' });
  const db = openDatabase(config.dbPath, logger);

  const auth =
    googleAuth ||
    {
      status: () => ({
        configured: true,
        authorized: true,
        status: 'active',
        scopes: 'https://www.googleapis.com/auth/colaboratory',
        redirect_uri: config.google.redirectUri,
      }),
      getAccessToken: async () => 'test-token',
    };

  const client = new ColabMcpClient({
    url: config.upstream.url,
    getAccessToken: (options) => auth.getAccessToken(options),
    logger,
    timeoutMs: config.upstream.timeoutMs,
    maxConcurrency: 8,
  });
  const manager = new RuntimeManager({ config, db, client, logger });
  const files = new FileTransfer({
    config,
    db,
    logger,
    client,
    getConnectionInfo: (name, options) => manager.getConnectionInfo(name, options),
  });
  const { app } = createHttpApp({ config, db, logger, manager, files, googleAuth: auth, client });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    dir,
    config,
    db,
    manager,
    files,
    client,
    googleAuth: auth,
    url: `http://127.0.0.1:${port}/mcp`,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      try {
        db.close();
      } catch {
        // ignore
      }
    },
  };
}

function parseBody(text, contentType) {
  if ((contentType || '').includes('text/event-stream')) {
    const messages = [];
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (data) {
        try {
          messages.push(JSON.parse(data));
        } catch {
          // keepalive
        }
      }
    }
    return messages[messages.length - 1];
  }
  return text ? JSON.parse(text) : null;
}

let nextId = 1;

export async function mcpPost(url, payload, { token = TEST_TOKEN, timeoutMs = 15000 } = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: parseBody(text, response.headers.get('content-type')) };
}

export async function initialize(url, { token } = {}) {
  const response = await mcpPost(
    url,
    {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    },
    { token },
  );
  await mcpPost(url, { jsonrpc: '2.0', method: 'notifications/initialized' }, { token });
  return response;
}

export async function callTool(url, name, args = {}, options = {}) {
  return mcpPost(
    url,
    { jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } },
    options,
  );
}

export function toolJson(response) {
  const result = response.body?.result;
  if (!result) return null;
  const text = result.content?.find((part) => part.type === 'text')?.text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function freePort() {
  const server = http.createServer();
  server.listen(0, '127.0.0.1');
  const port = server.address().port;
  server.close();
  return port;
}
