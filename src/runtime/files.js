import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { PolicyError, UpstreamError, ValidationError } from '../errors.js';
import { decryptJsonWithFallback } from '../crypto.js';
import { now } from '../db.js';

const TOKEN_AAD = 'colabridge/runtime-proxy-token/v1';
// Written by releases before the project was renamed. Reading it keeps cached
// runtime connections alive across the upgrade.
const LEGACY_TOKEN_AAD = 'colab-mcp/runtime-proxy-token/v1';
const TOKEN_REFRESH_SKEW_MS = 5 * 60 * 1000;

function normalizeRemotePath(input, allowedPrefixes) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ValidationError('remote_path is required');
  }
  if (input.startsWith('/') || input.includes('\\') || input.includes('\0')) {
    throw new ValidationError('remote_path must be a relative path without a leading slash or backslashes');
  }
  const parts = input.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) {
    throw new ValidationError('remote_path must not contain empty, "." or ".." segments');
  }
  if (!allowedPrefixes.some((prefix) => parts[0] === prefix)) {
    throw new ValidationError(
      `remote_path must start with an allowed prefix: ${allowedPrefixes.join(', ')}`,
    );
  }
  return { normalized: parts.join('/'), encoded: parts.map(encodeURIComponent).join('/'), parts };
}

function resolveLocalPath(root, input, { mustExist }) {
  if (typeof input !== 'string' || !input.trim()) throw new ValidationError('local_path is required');
  if (path.isAbsolute(input)) throw new ValidationError('local_path must be relative to the transfer root');
  const resolved = path.resolve(root, input);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new ValidationError('local_path escapes the configured transfer root');
  }
  const rootReal = fs.realpathSync(rootResolved);
  if (mustExist) {
    let real;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      throw new ValidationError(`local_path does not exist inside the transfer root: ${input}`);
    }
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new ValidationError('local_path resolves outside the configured transfer root');
    }
    return { absolute: real, relative: path.relative(rootReal, real) };
  }
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o750 });
  const parentReal = fs.realpathSync(parent);
  if (parentReal !== rootReal && !parentReal.startsWith(rootReal + path.sep)) {
    throw new ValidationError('local_path parent resolves outside the configured transfer root');
  }
  return { absolute: path.join(parentReal, path.basename(resolved)), relative: path.relative(rootReal, resolved) };
}

export class FileTransfer {
  constructor({ config, db, logger, client, getConnectionInfo }) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.client = client;
    this.getConnectionInfo = getConnectionInfo;
  }

  async connection(runtimeName, { forceRefresh = false } = {}) {
    const row = this.db
      .prepare('SELECT url, token_encrypted, expire_at FROM runtime_connection WHERE runtime_name = ?')
      .get(runtimeName);
    if (!forceRefresh && row && row.expire_at > now() + TOKEN_REFRESH_SKEW_MS) {
      return {
        url: row.url,
        token: decryptJsonWithFallback(
          this.config.encryptionKey,
          row.token_encrypted,
          TOKEN_AAD,
          LEGACY_TOKEN_AAD,
        ).token,
      };
    }
    return this.getConnectionInfo(runtimeName, { forceRefresh: true });
  }

  async #request(runtimeName, requestFactory, { retryOnAuth = true } = {}) {
    let connection = await this.connection(runtimeName);
    let response = await requestFactory(connection);
    if ((response.status === 401 || response.status === 404) && retryOnAuth) {
      this.logger.warn({ runtime: runtimeName, status: response.status }, 'runtime proxy token rejected; refreshing');
      connection = await this.connection(runtimeName, { forceRefresh: true });
      response = await requestFactory(connection);
    }
    return { response, connection };
  }

  async ensureDirectories(runtimeName, parts) {
    for (let i = 1; i < parts.length; i += 1) {
      const dir = parts.slice(0, i).map(encodeURIComponent).join('/');
      const { response } = await this.#request(runtimeName, (connection) =>
        fetch(`${connection.url}/api/contents/${dir}`, {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            'X-Colab-Runtime-Proxy-Token': connection.token,
          },
          body: JSON.stringify({ type: 'directory' }),
          signal: AbortSignal.timeout(this.config.upstream.timeoutMs),
        }),
      );
      if (!response.ok && response.status !== 409) {
        const body = await response.text().catch(() => '');
        // Jupyter returns 400 with "already exists" for existing directories in
        // some versions; only treat that specific condition as success.
        if (!/already exists/i.test(body)) {
          throw new UpstreamError(
            'FILE_TRANSFER_FAILED',
            `Could not create remote directory ${parts.slice(0, i).join('/')}: HTTP ${response.status} ${body.slice(0, 200)}`,
            { httpStatus: 502 },
          );
        }
      }
    }
  }

  async upload({ runtimeName, localPath, remotePath, correlationId }) {
    const source = resolveLocalPath(this.config.transferRoot, localPath, { mustExist: true });
    const stat = await fsp.stat(source.absolute);
    if (!stat.isFile()) throw new ValidationError('local_path must be a regular file');
    if (stat.size > this.config.maxTransferBytes) {
      throw new PolicyError(
        'FILE_TOO_LARGE',
        `File exceeds MAX_TRANSFER_BYTES (${stat.size} > ${this.config.maxTransferBytes})`,
      );
    }
    const remote = normalizeRemotePath(remotePath, this.config.allowedRemotePrefixes);
    await this.ensureDirectories(runtimeName, remote.parts);

    const chunkSize = this.config.uploadChunkBytes;
    const totalChunks = Math.max(1, Math.ceil(stat.size / chunkSize));
    const handle = await fsp.open(source.absolute, 'r');
    let sent = 0;
    try {
      for (let index = 0; index < totalChunks; index += 1) {
        const length = Math.min(chunkSize, stat.size - index * chunkSize);
        const buffer = Buffer.allocUnsafe(length);
        const { bytesRead } = await handle.read(buffer, 0, length, index * chunkSize);
        const body = {
          type: 'file',
          format: 'base64',
          content: buffer.subarray(0, bytesRead).toString('base64'),
        };
        if (totalChunks > 1) body.chunk = index === totalChunks - 1 ? -1 : index + 1;
        const { response } = await this.#request(runtimeName, (connection) =>
          fetch(`${connection.url}/api/contents/${remote.encoded}`, {
            method: 'PUT',
            headers: {
              'content-type': 'application/json',
              'X-Colab-Runtime-Proxy-Token': connection.token,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(120000),
          }),
        );
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new UpstreamError(
            'FILE_TRANSFER_FAILED',
            `Upload chunk ${index + 1}/${totalChunks} failed: HTTP ${response.status} ${text.slice(0, 300)}`,
            { httpStatus: 502, retryable: response.status >= 500 },
          );
        }
        sent += bytesRead;
        this.logger.info(
          { correlation_id: correlationId, runtime: runtimeName, path: remote.normalized, chunk: index + 1, total_chunks: totalChunks, bytes: bytesRead },
          'uploaded chunk to Colab runtime',
        );
      }
    } finally {
      await handle.close();
    }
    return {
      ok: true,
      remote_path: remote.normalized,
      bytes: sent,
      chunks: totalChunks,
      local_path: source.relative,
    };
  }

  async download({ runtimeName, remotePath, localPath, overwrite = false, expectedSha256, correlationId }) {
    const remote = normalizeRemotePath(remotePath, this.config.allowedRemotePrefixes);
    const destination = resolveLocalPath(this.config.transferRoot, localPath, { mustExist: false });
    if (!overwrite && fs.existsSync(destination.absolute)) {
      throw new PolicyError('FILE_EXISTS', `Destination already exists: ${destination.relative} (set overwrite=true)`);
    }

    const partPath = `${destination.absolute}.part`;
    let offset = 0;
    try {
      offset = (await fsp.stat(partPath)).size;
    } catch {
      offset = 0;
    }
    if (offset > this.config.maxTransferBytes) {
      await fsp.rm(partPath, { force: true });
      offset = 0;
    }

    let attempts = 0;
    while (attempts < 3) {
      attempts += 1;
      try {
        const { response } = await this.#request(runtimeName, (connection) =>
          fetch(`${connection.url}/files/${remote.encoded}`, {
            headers: {
              'X-Colab-Runtime-Proxy-Token': connection.token,
              ...(offset > 0 ? { Range: `bytes=${offset}-` } : {}),
            },
            signal: AbortSignal.timeout(300000),
          }),
        );

        if (response.status === 416) {
          // Already complete.
          break;
        }
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new UpstreamError(
            'FILE_TRANSFER_FAILED',
            `Download failed: HTTP ${response.status} ${text.slice(0, 300)}`,
            { httpStatus: 502, retryable: response.status >= 500 },
          );
        }

        if (offset > 0 && response.status === 200) {
          // Server ignored Range; restart from zero.
          offset = 0;
          await fsp.rm(partPath, { force: true });
        }

        let bytesThisAttempt = 0;
        const maxBytes = this.config.maxTransferBytes;
        const limiter = new Transform({
          transform(chunk, _encoding, callback) {
            bytesThisAttempt += chunk.length;
            if (offset + bytesThisAttempt > maxBytes) {
              callback(new PolicyError('FILE_TOO_LARGE', 'Download exceeds MAX_TRANSFER_BYTES'));
              return;
            }
            callback(null, chunk);
          },
        });

        await pipeline(
          Readable.fromWeb(response.body),
          limiter,
          fs.createWriteStream(partPath, { flags: offset > 0 ? 'a' : 'w', mode: 0o640 }),
        );
        offset += bytesThisAttempt;
        break;
      } catch (error) {
        if (error instanceof PolicyError) throw error;
        if (attempts >= 3 || error?.retryable === false) {
          throw error instanceof UpstreamError
            ? error
            : new UpstreamError('FILE_TRANSFER_FAILED', `Download failed: ${error.message}`, { httpStatus: 502 });
        }
        this.logger.warn(
          { correlation_id: correlationId, attempt: attempts, offset, err: error.message },
          'download interrupted; resuming with Range',
        );
        await sleep(500 * attempts);
      }
    }

    const stat = await fsp.stat(partPath);
    if (stat.size > this.config.maxTransferBytes) {
      await fsp.rm(partPath, { force: true });
      throw new PolicyError('FILE_TOO_LARGE', 'Download exceeds MAX_TRANSFER_BYTES');
    }
    const hash = await hashFile(partPath);
    if (expectedSha256 && hash !== expectedSha256.toLowerCase()) {
      await fsp.rm(partPath, { force: true });
      throw new PolicyError('CHECKSUM_MISMATCH', 'Downloaded file does not match the expected SHA-256', {
        expected: expectedSha256.toLowerCase(),
        actual: hash,
      });
    }
    await fsp.rename(partPath, destination.absolute);
    return {
      ok: true,
      remote_path: remote.normalized,
      local_path: destination.relative,
      bytes: stat.size,
      sha256: hash,
      checksum_verified: Boolean(expectedSha256),
      attempts,
    };
  }
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export { normalizeRemotePath, resolveLocalPath };
