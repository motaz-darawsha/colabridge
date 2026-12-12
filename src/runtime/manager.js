import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

import { AppError, ConflictError, PolicyError, UpstreamError, ValidationError, isRetryableCode } from '../errors.js';
import { decryptJsonWithFallback, encryptJson, sha256, uuid } from '../crypto.js';
import { now, withTransaction } from '../db.js';
import { parseToolResult, asArray, resourceName } from '../upstream/parse.js';

const TOKEN_AAD = 'colabridge/runtime-proxy-token/v1';
const LEGACY_TOKEN_AAD = 'colab-mcp/runtime-proxy-token/v1';
const EXECUTION_MAX_WAIT_MS = 600000;

function isGpu(runtime) {
  const spec = runtime?.runtimeSpec || {};
  return spec.variant === 'VARIANT_GPU' && String(spec.accelerator || 'NONE').toUpperCase() !== 'NONE';
}

function normalizeRuntime(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.runtime && typeof value.runtime === 'object') value = value.runtime;
  if (typeof value.name !== 'string' || !/^runtimes\/[A-Za-z0-9_-]+$/.test(value.name)) return null;
  return value;
}

function normalizeSpec(value) {
  if (!value || typeof value !== 'object') return null;
  const key = value.key || value.runtimeSpec || value;
  if (!key || typeof key !== 'object') return null;
  if (!key.variant || !key.accelerator || !key.shape) return null;
  // The upstream only sets `eligible: true` on specs the account can use. A
  // missing flag means NOT eligible; treating it as eligible makes the gateway
  // pick a spec Google rejects with `The caller does not have permission`.
  return { variant: key.variant, accelerator: key.accelerator, shape: key.shape, eligible: value.eligible === true };
}

function isUuid4(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value || '');
}

function toolFailure(res, context) {
  const error = new UpstreamError(res.code, res.message || `${context} failed`, {
    retryable: isRetryableCode(res.code),
    result: res.result,
  });
  return error;
}

export class RuntimeManager {
  constructor({ config, db, client, logger }) {
    this.config = config;
    this.db = db;
    this.client = client;
    this.logger = logger;
  }

  // ------------------------------------------------------------------ reads

  async listRuntimes({ correlationId } = {}) {
    const res = await this.client.withRetry(
      () => this.client.callTool('list_runtimes', {}, { correlationId }),
      { attempts: this.config.upstream.retryAttempts, correlationId, operation: 'list_runtimes' },
    );
    if (res.isError) throw toolFailure(res, 'list_runtimes');
    const parsed = parseToolResult(res.result);
    return asArray(parsed, 'runtimes').map(normalizeRuntime).filter(Boolean);
  }

  async listRuntimeSpecs({ correlationId } = {}) {
    const res = await this.client.withRetry(
      () => this.client.callTool('list_runtime_specs', {}, { correlationId }),
      { attempts: this.config.upstream.retryAttempts, correlationId, operation: 'list_runtime_specs' },
    );
    if (res.isError) throw toolFailure(res, 'list_runtime_specs');
    const parsed = parseToolResult(res.result);
    return asArray(parsed, 'runtimeSpecs').map(normalizeSpec).filter(Boolean);
  }

  async getSubscription({ correlationId } = {}) {
    const res = await this.client.withRetry(
      () => this.client.callTool('get_subscription', {}, { correlationId }),
      { attempts: this.config.upstream.retryAttempts, correlationId, operation: 'get_subscription' },
    );
    if (res.isError) throw toolFailure(res, 'get_subscription');
    return parseToolResult(res.result);
  }

  async getRuntime(name, { correlationId } = {}) {
    if (!/^runtimes\/[A-Za-z0-9_-]+$/.test(name || '')) {
      throw new ValidationError('name must have the form runtimes/{runtime_id}');
    }
    const res = await this.client.withRetry(
      () => this.client.callTool('get_runtime', { name }, { correlationId }),
      { attempts: this.config.upstream.retryAttempts, correlationId, operation: 'get_runtime' },
    );
    if (res.isError) throw toolFailure(res, 'get_runtime');
    const runtime = normalizeRuntime(parseToolResult(res.result));
    if (!runtime) throw new UpstreamError('UPSTREAM_PROTOCOL_ERROR', 'get_runtime returned no runtime');
    this.upsertRuntime(runtime, 'get_runtime');
    return runtime;
  }

  async listSessions(runtimeName, { correlationId } = {}) {
    const res = await this.client.withRetry(
      () => this.client.callTool('list_sessions', { parent: runtimeName }, { correlationId }),
      { attempts: this.config.upstream.retryAttempts, correlationId, operation: 'list_sessions' },
    );
    if (res.isError) throw toolFailure(res, 'list_sessions');
    const parsed = parseToolResult(res.result);
    const sessions = asArray(parsed, 'sessions').map((s) => resourceName(s)).filter(Boolean);
    return sessions;
  }

  // --------------------------------------------------------------- state db

  upsertRuntime(runtime, source = 'list_runtimes') {
    const spec = runtime.runtimeSpec || {};
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO runtimes(name, runtime_id, spec_json, variant, accelerator, shape, status, source, created_at, last_seen_at)
         VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           spec_json = excluded.spec_json,
           variant = excluded.variant,
           accelerator = excluded.accelerator,
           shape = excluded.shape,
           status = 'active',
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        runtime.name,
        runtime.name.split('/')[1],
        JSON.stringify(spec),
        spec.variant || null,
        spec.accelerator || null,
        spec.shape || null,
        source,
        ts,
        ts,
      );
  }

  markRuntimeMissing(name, reason = 'not listed by Colab') {
    this.db
      .prepare(`UPDATE runtimes SET status = 'missing' WHERE name = ?`)
      .run(name);
    this.db
      .prepare(`UPDATE sessions SET status = 'closed' WHERE runtime_name = ? AND status = 'active'`)
      .run(name);
    this.logger.warn({ runtime: name, reason }, 'runtime marked missing');
  }

  touchRuntime(name) {
    this.db.prepare('UPDATE runtimes SET last_used_at = ? WHERE name = ?').run(now(), name);
  }

  getStoredRuntimePreference() {
    const rows = this.db.prepare('SELECT name, last_used_at FROM runtimes').all();
    return new Map(rows.map((row) => [row.name, row.last_used_at || 0]));
  }

  // ------------------------------------------------------------ runtime flow

  chooseExisting(runtimes, { requireGpu, accelerator }) {
    const preference = this.config.runtime.gpuPreference;
    const lastUsed = this.getStoredRuntimePreference();
    const filtered = runtimes.filter((runtime) => {
      if (!runtime?.runtimeSpec) return false;
      if (accelerator) return runtime.runtimeSpec.accelerator === accelerator;
      return requireGpu ? isGpu(runtime) : true;
    });
    filtered.sort((a, b) => {
      const aGpu = isGpu(a) ? 0 : 1;
      const bGpu = isGpu(b) ? 0 : 1;
      if (aGpu !== bGpu) return aGpu - bGpu;
      const aIndex = preference.indexOf(a.runtimeSpec.accelerator);
      const bIndex = preference.indexOf(b.runtimeSpec.accelerator);
      const aRank = aIndex === -1 ? 999 : aIndex;
      const bRank = bIndex === -1 ? 999 : bIndex;
      if (aRank !== bRank) return aRank - bRank;
      const aUsed = lastUsed.get(a.name) || 0;
      const bUsed = lastUsed.get(b.name) || 0;
      if (aUsed !== bUsed) return bUsed - aUsed;
      return a.name.localeCompare(b.name);
    });
    return filtered[0] || null;
  }

  chooseSpec(specs, { requireGpu, accelerator, variant, shape }) {
    const preferredVariant = variant || (requireGpu ? 'VARIANT_GPU' : null);
    const preference = this.config.runtime.gpuPreference;
    const eligible = specs.filter((spec) => spec.eligible);
    let candidates = eligible.filter((spec) => {
      if (accelerator && spec.accelerator !== accelerator) return false;
      if (preferredVariant && spec.variant !== preferredVariant) return false;
      if (preferredVariant === 'VARIANT_GPU' && spec.accelerator === 'NONE') return false;
      if (shape && spec.shape !== shape) return false;
      return true;
    });
    candidates.sort((a, b) => {
      const aIndex = preference.indexOf(a.accelerator);
      const bIndex = preference.indexOf(b.accelerator);
      return (aIndex === -1 ? 999 : aIndex) - (bIndex === -1 ? 999 : bIndex);
    });
    return candidates[0] || null;
  }

  async createRuntimeExplicit({ spec, requestId, runtimeId, waitMs = this.config.upstream.createWaitMs, correlationId }) {
    const specKey = { variant: spec.variant, accelerator: spec.accelerator, shape: spec.shape };
    const existing = requestId
      ? this.db.prepare('SELECT * FROM create_requests WHERE request_id = ?').get(requestId)
      : null;
    if (existing?.status === 'completed' && existing.runtime_name) {
      const runtime = await this.getRuntime(existing.runtime_name, { correlationId }).catch(() => null);
      return {
        status: 'ready',
        reused: true,
        request_id: requestId,
        runtime: runtime || { name: existing.runtime_name, runtimeSpec: specKey },
        gpu: isGpu(runtime || { runtimeSpec: specKey }),
        runtime_spec: specKey,
      };
    }
    const rid = requestId || uuid();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO create_requests(request_id, spec_json, status, created_at, updated_at)
           VALUES(?, ?, 'pending', ?, ?)`,
        )
        .run(rid, JSON.stringify(specKey), now(), now());
    }
    const budget = Math.min(Math.max(waitMs, 5000), 590000);
    const args = { requestId: rid, runtime: { runtimeSpec: specKey } };
    if (runtimeId) args.runtimeId = runtimeId;
    try {
      const res = await this.client.callTool('create_runtime', args, { timeoutMs: budget, correlationId });
      if (res.isError) {
        if (res.code === 'DEADLINE_EXCEEDED') {
          return {
            status: 'creating',
            request_id: rid,
            runtime_spec: specKey,
            resume_with: 'colab_ensure_runtime',
            message: 'Colab is still creating the runtime; repeat the identical request with the same requestId.',
          };
        }
        this.db
          .prepare(`UPDATE create_requests SET status = 'failed', error = ?, updated_at = ? WHERE request_id = ?`)
          .run(res.message.slice(0, 500), now(), rid);
        throw toolFailure(res, 'create_runtime');
      }
      const runtime = normalizeRuntime(parseToolResult(res.result));
      if (!runtime) throw new UpstreamError('UPSTREAM_PROTOCOL_ERROR', 'create_runtime returned no runtime');
      this.upsertRuntime(runtime, 'create_runtime');
      this.db
        .prepare(
          `UPDATE create_requests SET status = 'completed', runtime_name = ?, updated_at = ? WHERE request_id = ?`,
        )
        .run(runtime.name, now(), rid);
      return {
        status: 'ready',
        reused: false,
        request_id: rid,
        runtime,
        gpu: isGpu(runtime),
        runtime_spec: runtime.runtimeSpec,
      };
    } catch (error) {
      if (error?.code === 'DEADLINE_EXCEEDED_LOCAL') {
        return {
          status: 'creating',
          request_id: rid,
          runtime_spec: specKey,
          resume_with: 'colab_ensure_runtime',
          message: 'Local wait budget expired; Colab is still creating the runtime. Retry to resume.',
        };
      }
      this.db
        .prepare(`UPDATE create_requests SET status = 'failed', error = ?, updated_at = ? WHERE request_id = ?`)
        .run(String(error.message).slice(0, 500), now(), rid);
      throw error;
    }
  }

  async pendingCreate(specKey) {
    const row = this.db
      .prepare(
        `SELECT request_id, spec_json, created_at FROM create_requests
         WHERE status = 'pending' AND spec_json = ? AND created_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(JSON.stringify(specKey), now() - 30 * 60 * 1000);
    return row || null;
  }

  async ensureRuntime({
    requireGpu = this.config.runtime.requireGpu,
    allowCpuFallback = this.config.runtime.allowCpuFallback,
    accelerator,
    variant,
    shape,
    allowCreate = true,
    waitMs = this.config.upstream.createWaitMs,
    correlationId,
    forceNew = false,
  } = {}) {
    const runtimes = await this.listRuntimes({ correlationId });
    const namesSeen = new Set(runtimes.map((r) => r.name));
    for (const row of this.db.prepare(`SELECT name FROM runtimes WHERE status = 'active'`).all()) {
      if (!namesSeen.has(row.name)) this.markRuntimeMissing(row.name);
    }
    for (const runtime of runtimes) this.upsertRuntime(runtime, 'list_runtimes');

    if (!forceNew) {
      const existing = this.chooseExisting(runtimes, { requireGpu, accelerator });
      if (existing) {
        this.touchRuntime(existing.name);
        return {
          status: 'ready',
          reused: true,
          runtime: existing,
          gpu: isGpu(existing),
          runtime_spec: existing.runtimeSpec,
        };
      }
    }

    if (!allowCreate) {
      throw new PolicyError(
        'NO_RUNTIME',
        requireGpu
          ? 'No eligible GPU runtime is running and runtime creation is disabled for this call.'
          : 'No runtime is running and runtime creation is disabled for this call.',
        { runtimes: runtimes.map((r) => r.name) },
      );
    }

    const specs = await this.listRuntimeSpecs({ correlationId });
    // COLAB_SHAPE acts as the default shape preference. COLAB_VARIANT is only
    // applied when set, so an empty value preserves the requireGpu-derived
    // variant instead of forcing the config default.
    const effectiveShape = shape || this.config.runtime.shape;
    const effectiveVariant = variant || this.config.runtime.variant || undefined;
    let effectiveRequireGpu = requireGpu;
    let spec = this.chooseSpec(specs, {
      requireGpu,
      accelerator,
      variant: effectiveVariant,
      shape: effectiveShape,
    });

    if (!spec && requireGpu && allowCpuFallback) {
      this.logger.warn({ correlationId }, 'no eligible GPU spec; explicit CPU fallback policy is enabled');
      effectiveRequireGpu = false;
      spec = this.chooseSpec(specs, {
        requireGpu: false,
        accelerator: undefined,
        variant: 'VARIANT_CPU',
        shape: effectiveShape,
      });
    }

    if (!spec) {
      throw new PolicyError(
        effectiveRequireGpu ? 'GPU_UNAVAILABLE' : 'NO_ELIGIBLE_SPEC',
        effectiveRequireGpu
          ? 'No eligible GPU runtime spec is available for this Google account. CPU fallback is disabled by policy.'
          : 'No eligible runtime spec is available for this Google account.',
        {
          eligible_specs: specs.filter((s) => s.eligible),
          hint: effectiveRequireGpu
            ? 'Check Colab subscription, accelerator capacity, or set COLAB_ALLOW_CPU_FALLBACK=true explicitly.'
            : 'Check the Colab subscription and active runtime quota.',
        },
      );
    }

    const specKey = { variant: spec.variant, accelerator: spec.accelerator, shape: spec.shape };
    const pending = await this.pendingCreate(specKey);
    const requestId = pending?.request_id || uuid();
    if (!pending) {
      this.db
        .prepare(
          `INSERT INTO create_requests(request_id, spec_json, status, created_at, updated_at)
           VALUES(?, ?, 'pending', ?, ?)`,
        )
        .run(requestId, JSON.stringify(specKey), now(), now());
    }

    const budget = Math.min(Math.max(waitMs, 5000), 590000);
    let attempt = 0;
    while (attempt < this.config.upstream.retryAttempts) {
      attempt += 1;
      try {
        const res = await this.client.callTool(
          'create_runtime',
          { requestId, runtime: { runtimeSpec: specKey } },
          { timeoutMs: budget, correlationId },
        );
        if (res.isError) {
          if (res.code === 'DEADLINE_EXCEEDED') {
            this.db
              .prepare(`UPDATE create_requests SET updated_at = ? WHERE request_id = ?`)
              .run(now(), requestId);
            return {
              status: 'creating',
              request_id: requestId,
              runtime_spec: specKey,
              resume_with: 'colab_ensure_runtime',
              message:
                'Colab is still creating the runtime. Call colab_ensure_runtime again with the same arguments; it resumes the identical create request without creating another runtime.',
            };
          }
          if (res.code === 'RESOURCE_EXHAUSTED' && attempt < this.config.upstream.retryAttempts) {
            await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.random() * 250);
            continue;
          }
          this.db
            .prepare(`UPDATE create_requests SET status = 'failed', error = ?, updated_at = ? WHERE request_id = ?`)
            .run(res.message.slice(0, 500), now(), requestId);
          throw toolFailure(res, 'create_runtime');
        }
        const runtime = normalizeRuntime(parseToolResult(res.result));
        if (!runtime) {
          throw new UpstreamError('UPSTREAM_PROTOCOL_ERROR', 'create_runtime returned no runtime');
        }
        this.upsertRuntime(runtime, 'create_runtime');
        this.db
          .prepare(
            `UPDATE create_requests SET status = 'completed', runtime_name = ?, updated_at = ? WHERE request_id = ?`,
          )
          .run(runtime.name, now(), requestId);
        return {
          status: 'ready',
          reused: false,
          request_id: requestId,
          runtime,
          gpu: isGpu(runtime),
          runtime_spec: runtime.runtimeSpec,
        };
      } catch (error) {
        if (error?.code === 'DEADLINE_EXCEEDED_LOCAL') {
          this.db.prepare(`UPDATE create_requests SET updated_at = ? WHERE request_id = ?`).run(now(), requestId);
          return {
            status: 'creating',
            request_id: requestId,
            runtime_spec: specKey,
            resume_with: 'colab_ensure_runtime',
            message:
              'The local wait budget expired while Colab was creating the runtime. It is still being created. Call colab_ensure_runtime again; the same requestId is reused.',
          };
        }
        if (isRetryableCode(error.code) && attempt < this.config.upstream.retryAttempts) {
          await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)) + Math.random() * 250);
          continue;
        }
        this.db
          .prepare(`UPDATE create_requests SET status = 'failed', error = ?, updated_at = ? WHERE request_id = ?`)
          .run(String(error.message).slice(0, 500), now(), requestId);
        throw error;
      }
    }
    throw new PolicyError('RUNTIME_CREATE_FAILED', 'Runtime creation did not complete', { request_id: requestId });
  }

  // ---------------------------------------------------------------- sessions

  sessionIdFor(runtimeName, purpose) {
    const safePurpose = String(purpose || 'default')
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 20) || 'default';
    const suffix = sha256(`${runtimeName}:${safePurpose}`).slice(0, 10);
    return `gw-${safePurpose}-${suffix}`;
  }

  async createSession(runtimeName, { sessionId, correlationId } = {}) {
    if (!/^runtimes\/[A-Za-z0-9_-]+$/.test(runtimeName || '')) {
      throw new ValidationError('runtime must have the form runtimes/{runtime_id}');
    }
    const args = { parent: runtimeName };
    if (sessionId) args.sessionId = sessionId;
    const res = await this.client.withRetry(
      () => this.client.callTool('create_session', args, { correlationId }),
      { attempts: this.config.upstream.retryAttempts, correlationId, operation: 'create_session' },
    );
    if (res.isError) throw toolFailure(res, 'create_session');
    const parsed = parseToolResult(res.result);
    const name = resourceName(parsed) || resourceName(parsed?.session);
    if (!name) throw new UpstreamError('UPSTREAM_PROTOCOL_ERROR', 'create_session returned no session name');
    return name;
  }

  /**
   * Persists a session opened through the low-level create_session tool. The
   * high-level ensureSession path records its own row because it needs the
   * purpose and reuse semantics; this keeps tool handlers out of SQL.
   */
  recordSession(name, runtimeName, purpose = 'manual') {
    this.db
      .prepare(
        `INSERT INTO sessions(name, runtime_name, session_id, purpose, status, created_at, last_used_at)
         VALUES(?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(name) DO UPDATE SET status = 'active', last_used_at = excluded.last_used_at`,
      )
      .run(name, runtimeName, name.split('/').pop(), purpose, now(), now());
    this.touchRuntime(runtimeName);
    return { name };
  }

  async ensureSession(runtimeName, { purpose = 'default', correlationId } = {}) {
    const existing = this.db
      .prepare(
        `SELECT name FROM sessions WHERE runtime_name = ? AND purpose = ? AND status = 'active'
         ORDER BY last_used_at DESC LIMIT 1`,
      )
      .get(runtimeName, purpose);
    let upstreamSessions;
    try {
      upstreamSessions = await this.listSessions(runtimeName, { correlationId });
    } catch (error) {
      if (error?.code === 'NOT_FOUND') {
        this.markRuntimeMissing(runtimeName, 'list_sessions returned NOT_FOUND');
      }
      throw error;
    }
    if (existing && upstreamSessions.includes(existing.name)) {
      this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE name = ?').run(now(), existing.name);
      return { name: existing.name, reused: true };
    }
    if (existing) {
      this.db.prepare(`UPDATE sessions SET status = 'missing' WHERE name = ?`).run(existing.name);
    }

    const sessionId = this.sessionIdFor(runtimeName, purpose);
    const name = await this.createSession(runtimeName, { sessionId, correlationId });
    this.db
      .prepare(
        `INSERT INTO sessions(name, runtime_name, session_id, purpose, status, created_at, last_used_at)
         VALUES(?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(name) DO UPDATE SET status = 'active', last_used_at = excluded.last_used_at`,
      )
      .run(name, runtimeName, name.split('/').pop(), purpose, now(), now());
    return { name, reused: false };
  }

  async deleteSession(name, { correlationId } = {}) {
    const res = await this.client.callTool('delete_session', { name }, { correlationId });
    if (res.isError) throw toolFailure(res, 'delete_session');
    this.db.prepare(`UPDATE sessions SET status = 'closed' WHERE name = ?`).run(name);
    return { deleted: true, name };
  }

  async deleteRuntime(name, { correlationId, allowMissing = false } = {}) {
    if (!this.config.runtime.exposeDeleteRuntime) {
      throw new PolicyError('FORBIDDEN', 'delete_runtime is disabled by policy (EXPOSE_DELETE_RUNTIME=false)');
    }
    const res = await this.client.callTool('delete_runtime', { name, allowMissing }, { correlationId });
    if (res.isError) throw toolFailure(res, 'delete_runtime');
    this.markRuntimeMissing(name, 'deleted');
    const parsed = parseToolResult(res.result);
    return { deleted: true, name, ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  }

  // ---------------------------------------------------------------- execution

  acquireLease(key, owner, ttlMs) {
    const ts = now();
    return withTransaction(this.db, () => {
      const row = this.db.prepare('SELECT owner, acquired_at, expires_at FROM leases WHERE key = ?').get(key);
      if (row && row.owner !== owner && row.expires_at > ts) {
        return { acquired: false, owner: row.owner, expiresAt: row.expires_at };
      }
      const acquiredAt = row && row.owner === owner ? row.acquired_at : ts;
      this.db
        .prepare(
          `INSERT INTO leases(key, owner, acquired_at, expires_at) VALUES(?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, acquired_at = excluded.acquired_at, expires_at = excluded.expires_at`,
        )
        .run(key, owner, acquiredAt, ts + ttlMs);
      return { acquired: true, expiresAt: ts + ttlMs };
    });
  }

  releaseLease(key, owner) {
    this.db.prepare('DELETE FROM leases WHERE key = ? AND owner = ?').run(key, owner);
  }

  pruneLeases() {
    const result = this.db.prepare('DELETE FROM leases WHERE expires_at < ?').run(now());
    return Number(result.changes || 0);
  }

  getExecution(executionId) {
    return this.db.prepare('SELECT * FROM executions WHERE execution_id = ?').get(executionId) || null;
  }

  async execute({
    code,
    runtimeName,
    sessionName,
    purpose = 'default',
    executionId,
    waitMs = this.config.upstream.executeWaitMs,
    correlationId,
    retryOnRuntimeLoss = false,
  }) {
    if (typeof code !== 'string' || !code.trim()) throw new ValidationError('code must be a non-empty string');
    if (Buffer.byteLength(code, 'utf8') > this.config.limits.maxCodeBytes) {
      throw new ValidationError(`code exceeds MAX_CODE_BYTES (${this.config.limits.maxCodeBytes})`);
    }
    if (executionId && !isUuid4(executionId)) {
      throw new ValidationError('execution_id must be a UUID v4');
    }
    const execId = executionId || randomUUID();
    const budget = Math.min(Math.max(waitMs, 1000), EXECUTION_MAX_WAIT_MS);

    const previous = this.getExecution(execId);
    if (previous) {
      if (previous.code_sha256 !== sha256(code)) {
        throw new ConflictError(
          'EXECUTION_ID_REUSED',
          'execution_id is already associated with different code. Use a new execution_id.',
          { execution_id: execId },
        );
      }
      if (previous.status === 'completed' && previous.result_json) {
        return { ...JSON.parse(previous.result_json), cached: true };
      }
    }

    let runtime = runtimeName;
    let session = sessionName;
    if (session && !runtime) {
      const row = this.db.prepare('SELECT runtime_name FROM sessions WHERE name = ?').get(session);
      if (row) runtime = row.runtime_name;
    }
    if (!runtime || !session) {
      const ensured = await this.ensureRuntime({ correlationId });
      runtime = ensured.runtime.name;
      const ensuredSession = await this.ensureSession(runtime, { purpose, correlationId });
      session = ensuredSession.name;
    } else {
      const sessionRow = this.db.prepare('SELECT runtime_name FROM sessions WHERE name = ?').get(session);
      if (sessionRow && sessionRow.runtime_name !== runtime) {
        throw new ValidationError('session does not belong to the supplied runtime');
      }
    }

    const leaseKey = `session:${session}`;
    const owner = `exec:${execId}`;
    const lease = this.acquireLease(leaseKey, owner, budget + 120000);
    if (!lease.acquired) {
      throw new ConflictError(
        'SESSION_BUSY',
        'Another execution is already running on this kernel. Wait for it or reattach to it; concurrent execution on one kernel is blocked.',
        {
          session,
          active_execution: lease.owner.replace(/^exec:/, ''),
          lease_expires_at: new Date(lease.expiresAt).toISOString(),
        },
      );
    }

    const ts = now();
    this.db
      .prepare(
        `INSERT INTO executions(execution_id, session_name, runtime_name, code, code_sha256, status, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, 'running', ?, ?)
         ON CONFLICT(execution_id) DO UPDATE SET
           status = 'running', attempts = attempts + 1, updated_at = excluded.updated_at, error = NULL`,
      )
      .run(execId, session, runtime, code, sha256(code), ts, ts);

    let attempts = 0;
    try {
      while (attempts < this.config.upstream.retryAttempts) {
        attempts += 1;
        let res;
        try {
          res = await this.client.callTool(
            'execute_code',
            { code, session, executionId: execId },
            { timeoutMs: budget, correlationId },
          );
        } catch (error) {
          if (error?.code === 'DEADLINE_EXCEEDED_LOCAL') {
            return this.#markRunning(execId, { session, runtime, correlationId, attempts, reason: 'local_wait_budget' });
          }
          if (error?.code === 'UNAVAILABLE' && attempts < this.config.upstream.retryAttempts) {
            await sleep(500 * attempts);
            continue;
          }
          if (error?.code === 'NOT_FOUND') {
            this.markRuntimeMissing(runtime, 'execute_code returned NOT_FOUND');
            if (retryOnRuntimeLoss) {
              return this.#rerunAfterRuntimeLoss({ code, purpose, correlationId });
            }
            this.#markFailed(execId, error.message);
            throw new ConflictError(
              'RUNTIME_LOST',
              'The Colab runtime no longer exists. The code was not automatically re-run because it may have had side effects.',
              {
                execution_id: execId,
                runtime,
                session,
                recovery: 'Call colab_ensure_runtime, then colab_execute with a new execution_id. Set retry_on_runtime_loss=true only for idempotent code.',
              },
            );
          }
          this.#markFailed(execId, error.message);
          throw error;
        }

        if (res.isError) {
          if (res.code === 'DEADLINE_EXCEEDED') {
            return this.#markRunning(execId, {
              session,
              runtime,
              correlationId,
              attempts,
              reason: 'upstream_deadline_exceeded',
            });
          }
          if (res.code === 'UNAVAILABLE' && attempts < this.config.upstream.retryAttempts) {
            await sleep(500 * attempts);
            continue;
          }
          if (res.code === 'RESOURCE_EXHAUSTED' && attempts < this.config.upstream.retryAttempts) {
            await sleep(Math.min(8000, 500 * 2 ** (attempts - 1)));
            continue;
          }
          if (res.code === 'NOT_FOUND') {
            this.markRuntimeMissing(runtime, 'execute_code tool result NOT_FOUND');
            if (retryOnRuntimeLoss) {
              return this.#rerunAfterRuntimeLoss({ code, purpose, correlationId });
            }
            this.#markFailed(execId, res.message);
            throw new ConflictError(
              'RUNTIME_LOST',
              'The Colab runtime no longer exists. The code was not automatically re-run because it may have had side effects.',
              {
                execution_id: execId,
                runtime,
                session,
                recovery: 'Call colab_ensure_runtime, then colab_execute with a new execution_id.',
              },
            );
          }
          this.#markFailed(execId, res.message);
          throw toolFailure(res, 'execute_code');
        }

        const parsed = parseToolResult(res.result);
        const envelope = {
          status: 'completed',
          execution_id: execId,
          runtime,
          session,
          output: parsed,
          content: res.result?.content,
          structured_content: res.result?.structuredContent,
          is_error: false,
          attempts,
        };
        this.db
          .prepare(
            `UPDATE executions SET status = 'completed', result_json = ?, error = NULL, attempts = ?, updated_at = ?, finished_at = ?
             WHERE execution_id = ?`,
          )
          .run(JSON.stringify(envelope), attempts, now(), now(), execId);
        this.releaseLease(leaseKey, owner);
        this.touchRuntime(runtime);
        this.db.prepare('UPDATE sessions SET last_used_at = ? WHERE name = ?').run(now(), session);
        return envelope;
      }
      throw new AppError('EXECUTION_FAILED', 'Execution did not complete after retries');
    } catch (error) {
      if (error?.code === 'RUNTIME_LOST') throw error;
      this.releaseLease(leaseKey, owner);
      throw error;
    }
  }

  #markRunning(execId, { session, runtime, correlationId, attempts, reason }) {
    this.db
      .prepare(`UPDATE executions SET status = 'running', attempts = ?, updated_at = ? WHERE execution_id = ?`)
      .run(attempts, now(), execId);
    this.logger.info({ execution_id: execId, session, correlation_id: correlationId, reason }, 'execution still running');
    return {
      status: 'running',
      execution_id: execId,
      runtime,
      session,
      attempts,
      reason,
      reattach_with: 'colab_reattach_execution',
      message:
        'Python is still running on the Colab kernel. Call colab_reattach_execution with this execution_id to wait for and retrieve the same result. Do not start a new execution on this session.',
    };
  }

  #markFailed(execId, message) {
    this.db
      .prepare(`UPDATE executions SET status = 'failed', error = ?, updated_at = ?, finished_at = ? WHERE execution_id = ?`)
      .run(String(message).slice(0, 2000), now(), now(), execId);
  }

  async #rerunAfterRuntimeLoss({ code, purpose, correlationId }) {
    this.logger.warn({ correlationId }, 'retrying execution after runtime loss (explicitly requested)');
    const ensured = await this.ensureRuntime({ correlationId });
    const session = await this.ensureSession(ensured.runtime.name, { purpose, correlationId });
    const rerun = await this.execute({
      code,
      runtimeName: ensured.runtime.name,
      sessionName: session.name,
      purpose,
      correlationId,
    });
    return { ...rerun, rerun_after_runtime_loss: true };
  }

  async reattach(executionId, { waitMs = this.config.upstream.executeWaitMs, correlationId } = {}) {
    const row = this.getExecution(executionId);
    if (!row) throw new ValidationError(`Unknown execution_id: ${executionId}`);
    if (row.status === 'completed' && row.result_json) {
      return { ...JSON.parse(row.result_json), cached: true };
    }
    if (!['running', 'unknown'].includes(row.status)) {
      throw new ConflictError('EXECUTION_NOT_RESUMABLE', `Execution is ${row.status}`, {
        execution_id: executionId,
        error: row.error,
      });
    }
    return this.execute({
      code: row.code,
      runtimeName: row.runtime_name,
      sessionName: row.session_name,
      executionId,
      waitMs,
      correlationId,
    });
  }

  // ------------------------------------------------------------ connection

  async getConnectionInfo(runtimeName, { forceRefresh = false, correlationId } = {}) {
    if (!forceRefresh) {
      const row = this.db
        .prepare('SELECT url, token_encrypted, expire_at FROM runtime_connection WHERE runtime_name = ?')
        .get(runtimeName);
      if (row && row.expire_at > now() + 5 * 60 * 1000) {
        return {
          url: row.url,
          token: decryptJsonWithFallback(
            this.config.encryptionKey,
            row.token_encrypted,
            TOKEN_AAD,
            LEGACY_TOKEN_AAD,
          ).token,
          expireAt: row.expire_at,
        };
      }
    }
    const runtime = await this.getRuntime(runtimeName, { correlationId });
    const info = runtime.connectionInfo;
    if (!info?.url || !info?.token) {
      throw new UpstreamError('NO_CONNECTION_INFO', `Runtime ${runtimeName} has no connectionInfo`);
    }
    let url;
    try {
      url = new URL(info.url);
    } catch {
      throw new UpstreamError('NO_CONNECTION_INFO', 'Runtime connectionInfo.url is not a valid URL');
    }
    if (url.protocol !== 'https:') {
      const loopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname);
      if (!(this.config.upstream.allowInsecureLocalProxy && loopback)) {
        throw new UpstreamError('NO_CONNECTION_INFO', 'Runtime connectionInfo.url must use HTTPS');
      }
    }
    const expireAt = info.expireTime ? Date.parse(info.expireTime) : now() + 55 * 60 * 1000;
    this.db
      .prepare(
        `INSERT INTO runtime_connection(runtime_name, url, token_encrypted, expire_at, updated_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(runtime_name) DO UPDATE SET url = excluded.url, token_encrypted = excluded.token_encrypted,
           expire_at = excluded.expire_at, updated_at = excluded.updated_at`,
      )
      .run(
        runtimeName,
        url.origin,
        encryptJson(this.config.encryptionKey, { token: info.token }, TOKEN_AAD),
        expireAt,
        now(),
      );
    return { url: url.origin, token: info.token, expireAt };
  }

  // ------------------------------------------------------------------ status

  async status({ refresh = false, correlationId } = {}) {
    const stored = this.db
      .prepare('SELECT name, variant, accelerator, shape, status, source, last_used_at FROM runtimes ORDER BY last_used_at DESC')
      .all();
    let subscription = null;
    let runtimes = null;
    let specs = null;
    let upstreamError = null;
    if (refresh) {
      try {
        subscription = await this.getSubscription({ correlationId });
        runtimes = await this.listRuntimes({ correlationId });
        specs = await this.listRuntimeSpecs({ correlationId });
      } catch (error) {
        upstreamError = { code: error.code || 'ERROR', message: error.message };
      }
    }
    const gpuRuntimes = (runtimes || []).filter(isGpu);
    return {
      subscription,
      runtimes: runtimes
        ? runtimes.map((r) => ({
            name: r.name,
            spec: r.runtimeSpec,
            gpu: isGpu(r),
            connection_expires_at: r.connectionInfo?.expireTime || null,
          }))
        : undefined,
      gpu_runtimes: runtimes ? gpuRuntimes.map((r) => r.name) : undefined,
      runtime_specs: specs,
      persisted_runtimes: stored,
      upstream_error: upstreamError,
      checked_at: new Date().toISOString(),
    };
  }
}

export { isGpu, isUuid4 };
