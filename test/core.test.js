import test from 'node:test';
import assert from 'node:assert/strict';

import { startMockColab } from './mock-upstream.js';
import {
  createGateway,
  initialize,
  mcpPost,
  callTool,
  toolJson,
  TEST_TOKEN,
  baseEnv,
} from './helpers.js';

let mock;
test.before(async () => {
  mock = await startMockColab();
});
test.after(async () => {
  await mock.close();
});
test.beforeEach(() => mock.reset());

async function withGateway(fn, options = {}) {
  const gateway = await createGateway({ upstreamUrl: mock.url, ...options });
  try {
    return await fn(gateway);
  } finally {
    await gateway.close();
  }
}

test('rejects missing and wrong bearer tokens with WWW-Authenticate', async () => {
  await withGateway(async (gateway) => {
    const missing = await initialize(gateway.url, { token: null });
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate'), /^Bearer /);

    const wrong = await initialize(gateway.url, { token: 'x'.repeat(48) });
    assert.equal(wrong.status, 401);

    const good = await initialize(gateway.url);
    assert.equal(good.status, 200);
    assert.equal(good.body.result.serverInfo.name, 'colabridge');
    assert.equal(good.body.result.protocolVersion, '2025-06-18');
  });
});

test('exposes a static tool list without delete_runtime by default', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    const listed = await mcpPost(gateway.url, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
    const names = listed.body.result.tools.map((tool) => tool.name);
    assert.equal(listed.status, 200);
    assert.equal(names.length, 15);
    for (const required of [
      'get_subscription',
      'list_runtime_specs',
      'list_runtimes',
      'get_runtime',
      'create_runtime',
      'create_session',
      'list_sessions',
      'execute_code',
      'delete_session',
      'colab_status',
      'colab_ensure_runtime',
      'colab_execute',
      'colab_upload_file',
      'colab_download_file',
      'colab_reattach_execution',
    ]) {
      assert.ok(names.includes(required), `missing ${required}`);
    }
    assert.ok(!names.includes('delete_runtime'));
    const exec = listed.body.result.tools.find((tool) => tool.name === 'colab_execute');
    assert.equal(exec.annotations.destructiveHint, true);
    const status = listed.body.result.tools.find((tool) => tool.name === 'colab_status');
    assert.equal(status.annotations.readOnlyHint, true);
  });
});

test('delete_runtime is exposed only when explicitly enabled', async () => {
  await withGateway(
    async (gateway) => {
      await initialize(gateway.url);
      const listed = await mcpPost(gateway.url, { jsonrpc: '2.0', id: 8, method: 'tools/list' });
      assert.ok(listed.body.result.tools.some((tool) => tool.name === 'delete_runtime'));

      const ensured = toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
      const deleted = toolJson(await callTool(gateway.url, 'delete_runtime', { name: ensured.runtime.name }));
      assert.equal(deleted.deleted, true);
      assert.equal(mock.state.runtimes.some((runtime) => runtime.name === ensured.runtime.name), false);
    },
    { overrides: { EXPOSE_DELETE_RUNTIME: 'true' } },
  );
});

test('low-level tools work through the gateway', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);

    const specs = toolJson(await callTool(gateway.url, 'list_runtime_specs'));
    const t4 = specs.runtimeSpecs.find((spec) => spec.accelerator === 'T4' && spec.eligible === true);
    assert.ok(t4, 'expected an eligible T4 spec');

    const created = toolJson(
      await callTool(gateway.url, 'create_runtime', {
        runtimeSpec: { variant: t4.variant, accelerator: t4.accelerator, shape: t4.shape },
      }),
    );
    assert.equal(created.status, 'ready');
    const name = created.runtime.name;

    const got = toolJson(await callTool(gateway.url, 'get_runtime', { name }));
    assert.equal(got.name, name);

    const listed = toolJson(await callTool(gateway.url, 'list_runtimes'));
    assert.ok(listed.runtimes.some((runtime) => runtime.name === name));

    const session = toolJson(await callTool(gateway.url, 'create_session', { parent: name, purpose: 'low-level' }));
    const sessions = toolJson(await callTool(gateway.url, 'list_sessions', { parent: name }));
    assert.ok(sessions.sessions.some((item) => item.name === session.name));

    const execution = toolJson(
      await callTool(gateway.url, 'execute_code', { session: session.name, code: 'increment()' }),
    );
    assert.equal(execution.status, 'completed');

    const deleted = toolJson(await callTool(gateway.url, 'delete_session', { name: session.name }));
    assert.equal(deleted.deleted, true);
  });
});

test('colab_status reads subscription and eligible specs', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    const response = await callTool(gateway.url, 'colab_status', { refresh: true });
    const body = toolJson(response);
    assert.equal(body.subscription.tier, 'SUBSCRIPTION_TIER_FREE');
    assert.equal(body.runtime_specs.length, 4);
    assert.equal(body.runtime_specs[1].eligible, false);
    assert.equal(body.runtime_specs[2].eligible, true);
    assert.equal(body.policy.require_gpu, true);
    assert.equal(body.policy.allow_cpu_fallback, false);
    assert.equal(body.oauth.authorized, true);
  });
});

test('ensures a GPU runtime once and reuses it', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    const first = toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    assert.equal(first.status, 'ready');
    assert.equal(first.reused, false);
    assert.equal(first.gpu, true);
    assert.equal(first.runtime_spec.accelerator, 'T4');
    assert.equal(first.runtime_spec.shape, 'SHAPE_STANDARD');
    assert.equal(mock.state.createCalls, 1);

    const second = toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    assert.equal(second.status, 'ready');
    assert.equal(second.reused, true);
    assert.equal(second.runtime.name, first.runtime.name);
    assert.equal(mock.state.createCalls, 1);
    assert.equal(mock.state.runtimes.length, 1);
  });
});

test('does not silently fall back to CPU when no GPU spec is eligible', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    const original = mock.state.runtimes;
    mock.state.runtimes = [];
    // Force only CPU eligibility by making the existing GPU spec ineligible is
    // not possible through the mock; instead require a missing accelerator.
    const response = await callTool(gateway.url, 'colab_ensure_runtime', { accelerator: 'V100' });
    const body = toolJson(response);
    assert.equal(response.body.result.isError, true);
    assert.equal(body.error, 'GPU_UNAVAILABLE');
    assert.equal(mock.state.createCalls, 0);
    mock.state.runtimes = original;
  });
});

test('Python kernel state persists across colab_execute calls', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    const first = toolJson(await callTool(gateway.url, 'colab_execute', { code: 'increment()' }));
    assert.equal(first.status, 'completed');
    assert.equal(first.output.stdout, 'COUNT=1\n');
    const second = toolJson(await callTool(gateway.url, 'colab_execute', { code: 'increment()' }));
    assert.equal(second.status, 'completed');
    assert.equal(second.output.stdout, 'COUNT=2\n');
    assert.equal(second.session, first.session);
    assert.equal(mock.state.sessions.size, 1);
    assert.equal(mock.state.executeRuns, 2);
  });
});

test('long executions return running and reattach without running code twice', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    const started = toolJson(
      await callTool(gateway.url, 'colab_execute', {
        code: 'sleep:1500',
        wait_seconds: 1,
      }),
    );
    assert.equal(started.status, 'running');
    assert.ok(started.execution_id);
    assert.equal(mock.state.executeRuns, 1);

    const resumed = toolJson(
      await callTool(gateway.url, 'colab_reattach_execution', {
        execution_id: started.execution_id,
        wait_seconds: 5,
      }),
    );
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.execution_id, started.execution_id);
    assert.equal(mock.state.executeRuns, 1);

    const cached = toolJson(
      await callTool(gateway.url, 'colab_reattach_execution', {
        execution_id: started.execution_id,
      }),
    );
    assert.equal(cached.status, 'completed');
    assert.equal(cached.cached, true);
    assert.equal(mock.state.executeRuns, 1);
  });
});

test('blocks concurrent executions on the same kernel', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    await callTool(gateway.url, 'colab_execute', { code: 'print(1)' });

    const first = callTool(gateway.url, 'colab_execute', {
      code: 'sleep:2000',
      wait_seconds: 5,
      timeoutMs: 15000,
    });
    await new Promise((resolve) => setTimeout(resolve, 350));
    const secondResponse = await callTool(gateway.url, 'colab_execute', { code: 'print(2)' });
    const second = toolJson(secondResponse);
    assert.equal(secondResponse.body.result.isError, true);
    assert.equal(second.error, 'SESSION_BUSY');

    const firstBody = toolJson(await first);
    assert.equal(firstBody.status, 'completed');
  });
});

test('does not auto-rerun code after runtime loss, and recovers on explicit retry', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    await callTool(gateway.url, 'colab_execute', { code: 'increment()' });
    const runsBefore = mock.state.executeRuns;

    mock.state.loseRuntimeOnExecute = true;
    const lostResponse = await callTool(gateway.url, 'colab_execute', { code: 'increment()' });
    const lost = toolJson(lostResponse);
    assert.equal(lostResponse.body.result.isError, true);
    assert.equal(lost.error, 'RUNTIME_LOST');
    assert.equal(mock.state.executeRuns, runsBefore, 'code must not be re-run automatically');

    const recovered = toolJson(await callTool(gateway.url, 'colab_ensure_runtime', { force_new: true }));
    assert.equal(recovered.status, 'ready');
    assert.equal(mock.state.createCalls, 2);

    mock.state.loseRuntimeOnExecute = true;
    const rerun = toolJson(
      await callTool(gateway.url, 'colab_execute', {
        code: 'increment()',
        retry_on_runtime_loss: true,
      }),
    );
    assert.equal(rerun.status, 'completed');
    assert.equal(rerun.rerun_after_runtime_loss, true);
    assert.equal(mock.state.createCalls, 3);
  });
});

test('parses SSE responses from the upstream MCP server', async () => {
  await withGateway(async (gateway) => {
    await initialize(gateway.url);
    mock.state.sseOnce = true;
    const body = toolJson(await callTool(gateway.url, 'get_subscription', {}));
    assert.equal(body.tier, 'SUBSCRIPTION_TIER_FREE');
  });
});

test('health endpoints report readiness and liveness', async () => {
  await withGateway(async (gateway) => {
    const live = await fetch(`${gateway.baseUrl}/health/live`);
    assert.equal(live.status, 200);
    const ready = await fetch(`${gateway.baseUrl}/health/ready`);
    assert.equal(ready.status, 200);
    const body = await ready.json();
    assert.equal(body.status, 'ready');
  });
});

test('enforces per-token rate limit', async () => {
  await withGateway(
    async (gateway) => {
      await initialize(gateway.url);
      const second = await mcpPost(gateway.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.ok([200, 429].includes(second.status));
      const third = await mcpPost(gateway.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
      assert.equal(third.status, 429);
    },
    { overrides: { RATE_LIMIT_PER_MINUTE: '2' } },
  );
});

test('rejects disallowed Origin headers', async () => {
  await withGateway(async (gateway) => {
    const response = await fetch(gateway.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${TEST_TOKEN}`,
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(response.status, 403);
  });
});

test('rejects oversized request bodies', async () => {
  await withGateway(
    async (gateway) => {
      const response = await fetch(gateway.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TEST_TOKEN}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: { code: 'a'.repeat(2000) } } }),
      });
      assert.equal(response.status, 413);
    },
    { overrides: { MAX_REQUEST_BODY: '1kb' } },
  );
});

test('uses the configured protocol version and accepts MCP-Protocol-Version header', async () => {
  await withGateway(async (gateway) => {
    const init = await mcpPost(gateway.url, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    });
    assert.equal(init.body.result.protocolVersion, '2025-06-18');

    const response = await fetch(gateway.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${TEST_TOKEN}`,
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    });
    assert.equal(response.status, 200);
  });
});

test('classifies Google permission errors and retryable codes', async () => {
  const { classifyUpstreamMessage, isRetryableCode } = await import('../src/errors.js');
  assert.equal(classifyUpstreamMessage('The caller does not have permission'), 'PERMISSION_DENIED');
  assert.equal(classifyUpstreamMessage('PERMISSION_DENIED: Colab API is disabled'), 'PERMISSION_DENIED');
  assert.equal(classifyUpstreamMessage('RESOURCE_EXHAUSTED: quota'), 'RESOURCE_EXHAUSTED');
  assert.equal(classifyUpstreamMessage('DEADLINE_EXCEEDED'), 'DEADLINE_EXCEEDED');
  assert.equal(classifyUpstreamMessage('something odd'), 'UPSTREAM_ERROR');
  assert.equal(isRetryableCode('PERMISSION_DENIED'), false);
  assert.equal(isRetryableCode('RESOURCE_EXHAUSTED'), true);
});

test('supports neutral auth env names and derives hosts from PUBLIC_BASE_URL', async () => {
  const { loadConfig } = await import('../src/config.js');
  const env = baseEnv({
    AUTH_BEARER_TOKENS: 'z'.repeat(40),
    MISTRAL_BEARER_TOKENS: '',
    ALLOWED_HOSTS: '',
    PUBLIC_BASE_URL: 'https://colab.example.com',
    GOOGLE_REFRESH_TOKEN: 'rt-config-test',
  });
  const config = loadConfig(env);
  assert.equal(config.authTokens[0], 'z'.repeat(40));
  assert.ok(config.allowedHosts.includes('colab.example.com'));
  assert.ok(config.allowedHosts.includes('localhost'));
  assert.equal(config.google.refreshToken, 'rt-config-test');

  assert.throws(
    () => loadConfig(baseEnv({ AUTH_BEARER_TOKENS: 'too-short', MISTRAL_BEARER_TOKENS: '' })),
    /at least 32 characters/,
  );
  assert.throws(
    () => loadConfig(baseEnv({ AUTH_BEARER_TOKENS: '', MISTRAL_BEARER_TOKENS: '' })),
    /AUTH_BEARER_TOKENS/,
  );
});

test('imports GOOGLE_REFRESH_TOKEN when the database is empty', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { loadConfig } = await import('../src/config.js');
  const { openDatabase } = await import('../src/db.js');
  const { TokenStore } = await import('../src/auth/token-store.js');
  const { GoogleAuth } = await import('../src/auth/google-oauth.js');
  const { createLogger } = await import('../src/logger.js');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colabridge-seed-'));
  const config = loadConfig(
    baseEnv({
      DB_PATH: path.join(dir, 'state.db'),
      TRANSFER_ROOT: path.join(dir, 'transfers'),
      GOOGLE_CLIENT_ID: 'client-id',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      GOOGLE_REFRESH_TOKEN: 'refresh-token-value',
    }),
  );
  const logger = createLogger({ level: 'silent' });
  const db = openDatabase(config.dbPath, logger);
  const tokenStore = new TokenStore({ db, key: config.encryptionKey, logger });

  let seen = null;
  const googleAuth = new GoogleAuth({
    config,
    db,
    tokenStore,
    logger,
    clientFactory: () => ({
      setCredentials(credentials) {
        seen = credentials;
      },
      async refreshAccessToken() {
        return {
          credentials: {
            access_token: 'seeded-access-token',
            expiry_date: Date.now() + 3600_000,
            scope: 'https://www.googleapis.com/auth/colaboratory',
          },
        };
      },
    }),
  });

  const result = await googleAuth.seedFromEnv();
  assert.equal(result.seeded, true);
  assert.equal(seen.refresh_token, 'refresh-token-value');
  assert.equal(tokenStore.load().refresh_token, 'refresh-token-value');
  assert.equal(tokenStore.status().authorized, true);

  const second = await googleAuth.seedFromEnv();
  assert.equal(second.seeded, false);
  db.close();
});
