import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { startMockColab } from './mock-upstream.js';
import { decryptJson, encryptJson } from '../src/crypto.js';
import { createGateway, initialize, callTool, toolJson } from './helpers.js';

let mock;
test.before(async () => {
  mock = await startMockColab();
});
test.after(async () => {
  await mock.close();
});
test.beforeEach(() => mock.reset());

async function withFiles(fn) {
  const gateway = await createGateway({ upstreamUrl: mock.url });
  try {
    await initialize(gateway.url);
    // Establish a runtime so connectionInfo is cached.
    toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    return await fn(gateway);
  } finally {
    await gateway.close();
  }
}

test('uploads a small file and verifies remote bytes', async () => {
  await withFiles(async (gateway) => {
    const payload = Buffer.from('hello colab\n');
    fs.writeFileSync(path.join(gateway.config.transferRoot, 'hello.txt'), payload);

    const body = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: 'hello.txt',
        remote_path: 'content/hello.txt',
      }),
    );
    assert.equal(body.ok, true);
    assert.equal(body.bytes, payload.length);
    assert.equal(body.chunks, 1);
    assert.deepEqual(mock.state.files.get('content/hello.txt'), payload);
    assert.deepEqual(
      mock.state.uploads.map((u) => u.path),
      ['content/hello.txt'],
    );
  });
});

test('chunks large uploads and sends the final chunk marker', async () => {
  await withFiles(async (gateway) => {
    const payload = Buffer.alloc(3000, 7);
    fs.writeFileSync(path.join(gateway.config.transferRoot, 'big.bin'), payload);

    const body = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: 'big.bin',
        remote_path: 'content/nested/big.bin',
      }),
    );
    assert.equal(body.bytes, 3000);
    assert.equal(body.chunks, 3);
    const chunks = mock.state.uploads.filter((u) => u.path === 'content/nested/big.bin');
    assert.deepEqual(
      chunks.map((c) => c.chunk),
      [1, 2, -1],
    );
    assert.deepEqual(mock.state.files.get('content/nested/big.bin'), payload);
  });
});

test('rejects path traversal and disallowed prefixes in both directions', async () => {
  await withFiles(async (gateway) => {
    fs.writeFileSync(path.join(gateway.config.transferRoot, 'ok.txt'), 'x');

    const traversal = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: 'ok.txt',
        remote_path: 'content/../../etc/passwd',
      }),
    );
    assert.equal(traversal.error, 'INVALID_ARGUMENT');

    const prefix = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: 'ok.txt',
        remote_path: 'etc/passwd',
      }),
    );
    assert.equal(prefix.error, 'INVALID_ARGUMENT');

    const localEscape = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: '../outside.txt',
        remote_path: 'content/x.txt',
      }),
    );
    assert.equal(localEscape.error, 'INVALID_ARGUMENT');

    const absolute = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: '/etc/passwd',
        remote_path: 'content/x.txt',
      }),
    );
    assert.equal(absolute.error, 'INVALID_ARGUMENT');
  });
});

test('downloads a file, verifies sha256, and refuses overwrite by default', async () => {
  await withFiles(async (gateway) => {
    const payload = Buffer.from('result,value\n1,42\n');
    mock.state.files.set('content/result.csv', payload);

    const body = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/result.csv',
        local_path: 'out/result.csv',
      }),
    );
    assert.equal(body.ok, true);
    assert.equal(body.bytes, payload.length);
    assert.equal(body.sha256.length, 64);
    assert.deepEqual(fs.readFileSync(path.join(gateway.config.transferRoot, 'out/result.csv')), payload);

    const expected = crypto.createHash('sha256').update(payload).digest('hex');
    const verified = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/result.csv',
        local_path: 'out/result.csv',
        overwrite: true,
        sha256: expected,
      }),
    );
    assert.equal(verified.checksum_verified, true);
    assert.equal(verified.sha256, expected);

    const mismatch = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/result.csv',
        local_path: 'out/corrupt.csv',
        sha256: '0'.repeat(64),
      }),
    );
    assert.equal(mismatch.error, 'CHECKSUM_MISMATCH');
    assert.equal(fs.existsSync(path.join(gateway.config.transferRoot, 'out/corrupt.csv')), false);

    // A cached runtime-proxy token from the old project name must still
    // decrypt, otherwise uploads/downloads break after the rename.
    const runtimeName = mock.state.runtimes[0].name;
    const row = gateway.db
      .prepare('SELECT token_encrypted FROM runtime_connection WHERE runtime_name = ?')
      .get(runtimeName);
    const legacyToken = decryptJson(
      gateway.config.encryptionKey,
      row.token_encrypted,
      'colabridge/runtime-proxy-token/v1',
    ).token;
    gateway.db
      .prepare('UPDATE runtime_connection SET token_encrypted = ? WHERE runtime_name = ?')
      .run(
        encryptJson(gateway.config.encryptionKey, { token: legacyToken }, 'colab-mcp/runtime-proxy-token/v1'),
        runtimeName,
      );
    const legacyRead = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/result.csv',
        local_path: 'out/legacy.csv',
      }),
    );
    assert.equal(legacyRead.ok, true);

    const again = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/result.csv',
        local_path: 'out/result.csv',
      }),
    );
    assert.equal(again.error, 'FILE_EXISTS');

    const overwritten = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/result.csv',
        local_path: 'out/result.csv',
        overwrite: true,
      }),
    );
    assert.equal(overwritten.ok, true);
  });
});

test('resumes an interrupted download from a .part file with Range', async () => {
  await withFiles(async (gateway) => {
    const payload = Buffer.from('0123456789abcdefghij');
    mock.state.files.set('content/resume.bin', payload);
    const partial = payload.subarray(0, 8);
    fs.mkdirSync(path.join(gateway.config.transferRoot, 'out'), { recursive: true });
    fs.writeFileSync(path.join(gateway.config.transferRoot, 'out/resume.bin.part'), partial);

    const body = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/resume.bin',
        local_path: 'out/resume.bin',
      }),
    );
    assert.equal(body.ok, true);
    assert.equal(body.bytes, payload.length);
    assert.deepEqual(fs.readFileSync(path.join(gateway.config.transferRoot, 'out/resume.bin')), payload);
  });
});

test('refreshes an expired runtime proxy token and retries the request', async () => {
  await withFiles(async (gateway) => {
    mock.state.staleProxyTokens.add(mock.state.proxyToken);
    mock.state.proxyToken = 'proxy-token-2';
    mock.state.files.set('content/token.txt', Buffer.from('token-ok'));

    const body = toolJson(
      await callTool(gateway.url, 'colab_download_file', {
        remote_path: 'content/token.txt',
        local_path: 'token.txt',
      }),
    );
    assert.equal(body.ok, true);
    assert.equal(fs.readFileSync(path.join(gateway.config.transferRoot, 'token.txt'), 'utf8'), 'token-ok');
  });
});

test('rejects files larger than MAX_TRANSFER_BYTES', async () => {
  const gateway = await createGateway({
    upstreamUrl: mock.url,
    overrides: { MAX_TRANSFER_BYTES: '8' },
  });
  try {
    await initialize(gateway.url);
    toolJson(await callTool(gateway.url, 'colab_ensure_runtime', {}));
    fs.writeFileSync(path.join(gateway.config.transferRoot, 'too-big.bin'), Buffer.alloc(9));
    const body = toolJson(
      await callTool(gateway.url, 'colab_upload_file', {
        local_path: 'too-big.bin',
        remote_path: 'content/too-big.bin',
      }),
    );
    assert.equal(body.error, 'FILE_TOO_LARGE');
  } finally {
    await gateway.close();
  }
});
