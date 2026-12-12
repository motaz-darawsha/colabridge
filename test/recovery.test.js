import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startMockColab } from './mock-upstream.js';
import { createGateway, initialize, callTool, toolJson } from './helpers.js';

let mock;
test.before(async () => {
  mock = await startMockColab();
});
test.after(async () => {
  await mock.close();
});
test.beforeEach(() => mock.reset());

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-restart-test-'));
  return { dbPath: path.join(dir, 'state.db'), transferRoot: path.join(dir, 'transfers') };
}

test('gateway restart reuses the same runtime and kernel session', async () => {
  const paths = workspace();
  const first = await createGateway({ upstreamUrl: mock.url, ...paths });
  try {
    await initialize(first.url);
    const runtime = toolJson(await callTool(first.url, 'colab_ensure_runtime', {}));
    const run = toolJson(await callTool(first.url, 'colab_execute', { code: 'increment()' }));
    assert.equal(run.output.stdout, 'COUNT=1\n');
    assert.equal(mock.state.createCalls, 1);
  } finally {
    await first.close();
  }

  const second = await createGateway({ upstreamUrl: mock.url, ...paths });
  try {
    await initialize(second.url);
    const ensured = toolJson(await callTool(second.url, 'colab_ensure_runtime', {}));
    assert.equal(ensured.reused, true);
    assert.equal(mock.state.createCalls, 1);

    const run = toolJson(await callTool(second.url, 'colab_execute', { code: 'increment()' }));
    assert.equal(run.status, 'completed');
    assert.equal(run.output.stdout, 'COUNT=2\n');
    assert.equal(mock.state.sessions.size, 1);
    assert.equal(mock.state.runtimes.length, 1);
  } finally {
    await second.close();
  }
});

test('a running execution survives restart and can be reattached without rerunning', async () => {
  const paths = workspace();
  const first = await createGateway({ upstreamUrl: mock.url, ...paths });
  let executionId;
  try {
    await initialize(first.url);
    const started = toolJson(
      await callTool(first.url, 'colab_execute', { code: 'sleep:1500', wait_seconds: 1 }),
    );
    assert.equal(started.status, 'running');
    executionId = started.execution_id;
    assert.equal(mock.state.executeRuns, 1);
  } finally {
    await first.close();
  }

  const second = await createGateway({ upstreamUrl: mock.url, ...paths });
  try {
    await initialize(second.url);
    const resumed = toolJson(
      await callTool(second.url, 'colab_reattach_execution', { execution_id: executionId, wait_seconds: 10 }),
    );
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.execution_id, executionId);
    assert.equal(mock.state.executeRuns, 1, 'the kernel must not run the code a second time');
  } finally {
    await second.close();
  }
});

test('runtime creation resumes with the same requestId after a timeout', async () => {
  const paths = workspace();
  const gateway = await createGateway({
    upstreamUrl: mock.url,
    ...paths,
    overrides: { COLAB_CREATE_WAIT_SECONDS: '5' },
  });
  try {
    await initialize(gateway.url);
    mock.state.createDelayMs = 8000;
    const started = toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    assert.equal(started.status, 'creating');
    assert.ok(started.request_id);
    assert.equal(mock.state.createRequestIds.length, 1);

    mock.state.createDelayMs = 5;
    const resumed = toolJson(
      await callTool(gateway.url, 'colab_ensure_runtime', { accelerator: 'T4' }),
    );
    assert.equal(resumed.status, 'ready');
    assert.equal(resumed.request_id, started.request_id);
    assert.equal(mock.state.createRequestIds[1], started.request_id);
    assert.equal(mock.state.runtimes.length, 1);
  } finally {
    await gateway.close();
  }
});

test('runtime marked missing from Colab is detected and replaced on demand', async () => {
  const paths = workspace();
  const gateway = await createGateway({ upstreamUrl: mock.url, ...paths });
  try {
    await initialize(gateway.url);
    toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    const old = mock.state.runtimes[0].name;
    mock.state.runtimes = [];

    const ensured = toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    assert.equal(ensured.status, 'ready');
    assert.equal(ensured.reused, false);
    assert.notEqual(ensured.runtime.name, old);
    const row = gateway.db.prepare('SELECT status FROM runtimes WHERE name = ?').get(old);
    assert.equal(row.status, 'missing');
    assert.equal(mock.state.createCalls, 2);
  } finally {
    await gateway.close();
  }
});
