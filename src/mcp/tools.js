import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/server';

import { errorToToolResult, jsonToolResult, ValidationError } from '../errors.js';
import { now } from '../db.js';
import { isUuid4 } from '../runtime/manager.js';
import { parseToolResult } from '../upstream/parse.js';

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const specSchema = z
  .object({
    variant: z.enum(['VARIANT_CPU', 'VARIANT_GPU', 'VARIANT_TPU']).describe('Runtime variant from list_runtime_specs'),
    accelerator: z.string().min(1).describe('Accelerator name from list_runtime_specs, e.g. T4, L4, A100, or NONE for CPU'),
    shape: z.enum(['SHAPE_STANDARD', 'SHAPE_HIGHMEM']).describe('Runtime shape from list_runtime_specs'),
  })
  .strict();

function waitSecondsSchema(defaultValue) {
  return z
    .number()
    .int()
    .min(1)
    .max(590)
    .optional()
    .describe(
      `How long this tool call waits for Colab before returning a resumable status. Default ${defaultValue}s. Keep below client/proxy timeouts; continue with reattach.`,
    );
}

function recordAudit({ db, correlationId, tool, status, startedAt, detail }) {
  try {
    db.prepare(
      'INSERT INTO audit(ts, correlation_id, tool, status, duration_ms, detail) VALUES(?, ?, ?, ?, ?, ?)',
    ).run(now(), correlationId, tool, status, Date.now() - startedAt, detail ? String(detail).slice(0, 500) : null);
  } catch {
    // Auditing must never break a tool call.
  }
}

function audited({ db, logger, correlationId, tool }, handler) {
  return async (args, extra) => {
    const startedAt = Date.now();
    try {
      const result = await handler(args, extra);
      recordAudit({ db, correlationId, tool, status: result?.isError ? 'tool_error' : 'ok', startedAt });
      return result;
    } catch (error) {
      logger.error(
        { correlation_id: correlationId, tool, code: error?.code, err: error?.message },
        'tool call failed',
      );
      recordAudit({ db, correlationId, tool, status: 'error', startedAt, detail: error?.code || error?.message });
      return errorToToolResult(error);
    }
  };
}

export function buildMcpServer({ config, db, logger, manager, files, googleAuth, correlationId }) {
  const server = new McpServer(
    { name: 'colabridge', version: '1.0.0', title: 'Colabridge - Google Colab MCP Gateway' },
    {
      instructions:
        'Persistent Google Colab gateway. Runtimes are reused, GPU is preferred, and CPU is never used silently. Python execution is stateful per session. If colab_execute returns status=running, call colab_reattach_execution with the same execution_id instead of starting new code. File transfer works between approved VPS folders and the Colab runtime; file bytes never pass through tool results.',
    },
  );

  const register = (name, cfg, handler) =>
    server.registerTool(name, cfg, audited({ db, logger, correlationId, tool: name }, handler));

  const corr = () => correlationId;

  // ---------------------------------------------------------- Colab passthrough

  register(
    'get_subscription',
    {
      title: 'Get Colab subscription',
      description: 'Returns the Google account Colab subscription tier (free, Pro, Pro+). Read-only.',
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () => jsonToolResult(await manager.getSubscription({ correlationId: corr() })),
  );

  register(
    'list_runtime_specs',
    {
      title: 'List Colab runtime specs',
      description:
        'Lists runtime specs (variant, accelerator, shape) and whether this Google account is eligible for each. Call before create_runtime. Read-only.',
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () =>
      jsonToolResult({
        runtimeSpecs: await manager.listRuntimeSpecs({ correlationId: corr() }),
      }),
  );

  register(
    'list_runtimes',
    {
      title: 'List Colab runtimes',
      description:
        'Lists existing Colab runtimes for this Google account, including GPU specs and connection info expiry. Reuse a runtime instead of creating one. Read-only.',
      inputSchema: z.object({}),
      annotations: READ,
    },
    async () =>
      jsonToolResult({
        runtimes: await manager.listRuntimes({ correlationId: corr() }),
      }),
  );

  register(
    'get_runtime',
    {
      title: 'Get Colab runtime',
      description:
        'Gets one runtime (runtimes/{runtime_id}), including runtimeSpec and connectionInfo. Read-only.',
      inputSchema: z.object({
        name: z.string().regex(/^runtimes\/[A-Za-z0-9_-]+$/).describe('Runtime name, e.g. runtimes/abc123'),
      }),
      annotations: READ,
    },
    async ({ name }) => jsonToolResult(await manager.getRuntime(name, { correlationId: corr() })),
  );

  register(
    'create_runtime',
    {
      title: 'Create Colab runtime',
      description:
        'Creates a runtime for an exact eligible spec and waits until ready. Creation is slow and quota-limited: prefer colab_ensure_runtime, which reuses runtimes and applies GPU policy. Pass requestId only if you need your own idempotency key; otherwise one is generated. On DEADLINE_EXCEEDED or a resumable timeout, repeat the identical call via colab_ensure_runtime; it does not create a second runtime.',
      inputSchema: z.object({
        runtimeSpec: specSchema.describe('Exact spec from list_runtime_specs with eligible=true'),
        requestId: z.string().uuid().optional().describe('UUID v4 idempotency key for this create request'),
        runtimeId: z.string().optional().describe('Optional user-supplied runtime ID (RFC-1034)'),
        wait_seconds: waitSecondsSchema(config.upstream.createWaitMs / 1000),
      }),
      annotations: WRITE,
    },
    async ({ runtimeSpec, requestId, runtimeId, wait_seconds }) =>
      jsonToolResult(
        await manager.createRuntimeExplicit({
          spec: runtimeSpec,
          requestId,
          runtimeId,
          waitMs: (wait_seconds || config.upstream.createWaitMs / 1000) * 1000,
          correlationId: corr(),
        }),
      ),
  );

  register(
    'create_session',
    {
      title: 'Create Colab kernel session',
      description:
        'Opens a Jupyter kernel session on a runtime and returns runtimes/{runtime}/sessions/{session}. Sessions share variables and imports. Reuse one session per task; close it with delete_session when done.',
      inputSchema: z.object({
        parent: z.string().regex(/^runtimes\/[A-Za-z0-9_-]+$/).describe('Runtime name, e.g. runtimes/abc123'),
        sessionId: z
          .string()
          .regex(/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/)
          .optional()
          .describe('Optional stable session ID; reusing it returns the existing open session'),
        purpose: z.string().max(40).optional().describe('Local label for this session'),
      }),
      annotations: WRITE,
    },
    async ({ parent, sessionId, purpose }) => {
      const name = await manager.createSession(parent, { sessionId, correlationId: corr() });
      db.prepare(
        `INSERT INTO sessions(name, runtime_name, session_id, purpose, status, created_at, last_used_at)
         VALUES(?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(name) DO UPDATE SET status = 'active', last_used_at = excluded.last_used_at`,
      ).run(name, parent, name.split('/').pop(), purpose || 'manual', now(), now());
      manager.touchRuntime(parent);
      return jsonToolResult({ name });
    },
  );

  register(
    'list_sessions',
    {
      title: 'List Colab kernel sessions',
      description: 'Lists open sessions on a runtime, including sessions you did not open. Read-only.',
      inputSchema: z.object({
        parent: z.string().regex(/^runtimes\/[A-Za-z0-9_-]+$/).describe('Runtime name'),
      }),
      annotations: READ,
    },
    async ({ parent }) => {
      const names = await manager.listSessions(parent, { correlationId: corr() });
      return jsonToolResult({ sessions: names.map((name) => ({ name })) });
    },
  );

  register(
    'execute_code',
    {
      title: 'Execute Python in Colab',
      description:
        'Low-level execution. Set exactly one target: session (stateful kernel) or runtime (new session that stays open). Pass a new UUID executionId for every new execution. Repeating the identical call with the same session and executionId reattaches to a running execution instead of running code twice. Long calls may return status=running; use colab_reattach_execution.',
      inputSchema: z.object({
        code: z.string().min(1).describe('Python source'),
        session: z
          .string()
          .regex(/^runtimes\/[A-Za-z0-9_-]+\/sessions\/[A-Za-z0-9_-]+$/)
          .optional()
          .describe('Session target: runtimes/{runtime}/sessions/{session}'),
        runtime: z
          .string()
          .regex(/^runtimes\/[A-Za-z0-9_-]+$/)
          .optional()
          .describe('Runtime target: runtimes/{runtime}'),
        executionId: z.string().uuid().optional().describe('UUID v4 resumable execution id (recommended)'),
        wait_seconds: waitSecondsSchema(config.upstream.executeWaitMs / 1000),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ code, session, runtime, executionId, wait_seconds }) => {
      if (Boolean(session) === Boolean(runtime)) {
        throw new ValidationError('Set exactly one of session or runtime');
      }
      if (session) {
        return jsonToolResult(
          await manager.execute({
            code,
            sessionName: session,
            executionId,
            waitMs: (wait_seconds || config.upstream.executeWaitMs / 1000) * 1000,
            correlationId: corr(),
          }),
        );
      }
      const ensured = await manager.ensureRuntime({ correlationId: corr() });
      const created = await manager.ensureSession(ensured.runtime.name, {
        purpose: `runtime-${String(executionId || '').slice(0, 8) || 'default'}`,
        correlationId: corr(),
      });
      return jsonToolResult(
        await manager.execute({
          code,
          runtimeName: ensured.runtime.name,
          sessionName: created.name,
          executionId,
          waitMs: (wait_seconds || config.upstream.executeWaitMs / 1000) * 1000,
          correlationId: corr(),
        }),
      );
    },
  );

  register(
    'delete_session',
    {
      title: 'Delete Colab kernel session',
      description:
        'Closes a session and discards its kernel state. Files it wrote stay on the runtime. Only close sessions you opened.',
      inputSchema: z.object({
        name: z
          .string()
          .regex(/^runtimes\/[A-Za-z0-9_-]+\/sessions\/[A-Za-z0-9_-]+$/)
          .describe('Full session name'),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ name }) => jsonToolResult(await manager.deleteSession(name, { correlationId: corr() })),
  );

  if (config.runtime.exposeDeleteRuntime) {
    register(
      'delete_runtime',
      {
        title: 'Delete Colab runtime (opt-in)',
        description:
          'Deletes a runtime and everything on it. This cannot be undone. Disabled unless EXPOSE_DELETE_RUNTIME=true.',
        inputSchema: z.object({
          name: z.string().regex(/^runtimes\/[A-Za-z0-9_-]+$/),
          allowMissing: z.boolean().optional(),
        }),
        annotations: DESTRUCTIVE,
      },
      async ({ name, allowMissing }) =>
        jsonToolResult(await manager.deleteRuntime(name, { correlationId: corr(), allowMissing: !!allowMissing })),
    );
  }

  // ------------------------------------------------------------ high-level UX

  register(
    'colab_status',
    {
      title: 'Colab gateway status',
      description:
        'Reports OAuth state, Colab subscription, runtimes, GPU availability, eligible runtime specs, and persisted gateway state. Set refresh=true to call Colab (slower, read-only).',
      inputSchema: z.object({
        refresh: z.boolean().optional().describe('Query Colab APIs now instead of only local state'),
      }),
      annotations: READ,
    },
    async ({ refresh }) => {
      const status = await manager.status({ refresh: !!refresh, correlationId: corr() });
      return jsonToolResult({
        oauth: googleAuth.status(),
        ...status,
        policy: {
          require_gpu: config.runtime.requireGpu,
          allow_cpu_fallback: config.runtime.allowCpuFallback,
          gpu_preference: config.runtime.gpuPreference,
          delete_runtime_exposed: config.runtime.exposeDeleteRuntime,
          execute_wait_ms: config.upstream.executeWaitMs,
        },
      });
    },
  );

  register(
    'colab_ensure_runtime',
    {
      title: 'Ensure a GPU Colab runtime',
      description:
        'Reuses a valid existing runtime, preferring GPU. Only creates a runtime when none is suitable. CPU fallback is disabled unless explicitly configured. If the create wait budget expires, returns status=creating with a request_id; call again to resume the identical request. Never deletes a runtime.',
      inputSchema: z.object({
        require_gpu: z.boolean().optional().describe('Override GPU requirement for this call'),
        accelerator: z.string().optional().describe('Require a specific accelerator, e.g. T4 or A100'),
        variant: z.enum(['VARIANT_CPU', 'VARIANT_GPU', 'VARIANT_TPU']).optional(),
        shape: z.enum(['SHAPE_STANDARD', 'SHAPE_HIGHMEM']).optional(),
        allow_create: z.boolean().optional().describe('Set false to only reuse an existing runtime'),
        force_new: z.boolean().optional().describe('Skip reuse and create another runtime (uses quota)'),
        wait_seconds: waitSecondsSchema(config.upstream.createWaitMs / 1000),
      }),
      annotations: WRITE,
    },
    async ({ require_gpu, accelerator, variant, shape, allow_create, force_new, wait_seconds }) =>
      jsonToolResult(
        await manager.ensureRuntime({
          requireGpu: require_gpu ?? config.runtime.requireGpu,
          accelerator,
          variant,
          shape,
          allowCreate: allow_create ?? true,
          forceNew: !!force_new,
          waitMs: (wait_seconds || config.upstream.createWaitMs / 1000) * 1000,
          correlationId: corr(),
        }),
      ),
  );

  register(
    'colab_execute',
    {
      title: 'Execute Python on Colab (recommended)',
      description:
        'Ensures a GPU runtime, reuses or creates a kernel session, and runs Python with persistent state. If status=running is returned, call colab_reattach_execution with the same execution_id; never start new code on a busy kernel. Concurrent execution on one kernel is blocked.',
      inputSchema: z.object({
        code: z.string().min(1).describe('Python source'),
        session: z
          .string()
          .regex(/^runtimes\/[A-Za-z0-9_-]+\/sessions\/[A-Za-z0-9_-]+$/)
          .optional()
          .describe('Reuse a specific session'),
        purpose: z
          .string()
          .max(40)
          .optional()
          .describe('Session label; the same purpose reuses the same kernel'),
        execution_id: z.string().uuid().optional().describe('Resume/idempotency key (UUID v4)'),
        wait_seconds: waitSecondsSchema(config.upstream.executeWaitMs / 1000),
        retry_on_runtime_loss: z
          .boolean()
          .optional()
          .describe('Only for idempotent code: after NOT_FOUND, create a fresh runtime/session and run again'),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ code, session, purpose, execution_id, wait_seconds, retry_on_runtime_loss }) =>
      jsonToolResult(
        await manager.execute({
          code,
          sessionName: session,
          purpose: purpose || 'default',
          executionId: execution_id,
          waitMs: (wait_seconds || config.upstream.executeWaitMs / 1000) * 1000,
          retryOnRuntimeLoss: !!retry_on_runtime_loss,
          correlationId: corr(),
        }),
      ),
  );

  register(
    'colab_reattach_execution',
    {
      title: 'Reattach to a running execution',
      description:
        'Waits again for a previously started execution and returns its output if it finished. Uses the same execution_id; safe after a gateway restart or client timeout. If it is still running, returns status=running again.',
      inputSchema: z.object({
        execution_id: z.string().uuid().describe('Execution UUID returned by colab_execute'),
        wait_seconds: waitSecondsSchema(config.upstream.executeWaitMs / 1000),
      }),
      annotations: READ,
    },
    async ({ execution_id, wait_seconds }) =>
      jsonToolResult(
        await manager.reattach(execution_id, {
          waitMs: (wait_seconds || config.upstream.executeWaitMs / 1000) * 1000,
          correlationId: corr(),
        }),
      ),
  );

  register(
    'colab_upload_file',
    {
      title: 'Upload file from VPS to Colab',
      description:
        'Uploads a file from the gateway transfer root on the VPS to the Colab runtime using the official runtime proxy (base64 chunks, <50 MB per request). local_path is relative to the transfer root; remote_path must start with an allowed prefix such as content/. Parent directories are created. Returns byte count and chunk count.',
      inputSchema: z.object({
        local_path: z.string().min(1).describe('Path relative to the VPS transfer root'),
        remote_path: z.string().min(1).describe('Runtime path without leading slash, e.g. content/data.csv'),
        runtime: z.string().regex(/^runtimes\/[A-Za-z0-9_-]+$/).optional().describe('Defaults to the ensured runtime'),
      }),
      annotations: WRITE,
    },
    async ({ local_path, remote_path, runtime }) => {
      const runtimeName = runtime || (await manager.ensureRuntime({ correlationId: corr() })).runtime.name;
      return jsonToolResult(
        await files.upload({ runtimeName, localPath: local_path, remotePath: remote_path, correlationId: corr() }),
      );
    },
  );

  register(
    'colab_download_file',
    {
      title: 'Download file from Colab to VPS',
      description:
        'Downloads a file from the Colab runtime into the gateway transfer root on the VPS using the official runtime proxy, with Range resume and SHA-256 verification. remote_path must start with an allowed prefix such as content/. local_path is relative to the transfer root.',
      inputSchema: z.object({
        remote_path: z.string().min(1).describe('Runtime path without leading slash, e.g. content/result.csv'),
        local_path: z.string().min(1).describe('Destination path relative to the VPS transfer root'),
        overwrite: z.boolean().optional().describe('Overwrite an existing destination'),
        runtime: z.string().regex(/^runtimes\/[A-Za-z0-9_-]+$/).optional().describe('Defaults to the ensured runtime'),
      }),
      annotations: WRITE,
    },
    async ({ remote_path, local_path, overwrite, runtime }) => {
      const runtimeName = runtime || (await manager.ensureRuntime({ correlationId: corr() })).runtime.name;
      return jsonToolResult(
        await files.download({
          runtimeName,
          remotePath: remote_path,
          localPath: local_path,
          overwrite: !!overwrite,
          correlationId: corr(),
        }),
      );
    },
  );

  return server;
}

export { isUuid4, parseToolResult };
