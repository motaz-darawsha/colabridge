import http from 'node:http';
import express from 'express';
import { setTimeout as sleep } from 'node:timers/promises';

/**
 * In-process stand-in for https://colaboratory.googleapis.com/mcp and the
 * runtime file proxy. It implements the exact documented tool shapes so the
 * gateway's lifecycle, idempotency, locking and file logic can be tested
 * without touching Google or creating real runtimes.
 */
export async function startMockColab() {
  const state = {
    runtimes: [],
    sessions: new Map(),
    executions: new Map(),
    files: new Map(),
    uploads: [],
    createCalls: 0,
    createRequestIds: [],
    createDelayMs: 5,
    failCreate: null,
    loseRuntimeOnExecute: false,
    executeRuns: 0,
    counters: { runtime: 0, session: 0 },
    token: 'test-token',
    proxyToken: 'proxy-token-1',
    staleProxyTokens: new Set(),
    sseOnce: false,
  };

  const app = express();
  app.use(express.json({ limit: '60mb' }));

  const ok = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  const err = (code, message) => ({ content: [{ type: 'text', text: `${code}: ${message}` }], isError: true });

  function runtimeByName(name) {
    return state.runtimes.find((runtime) => runtime.name === name);
  }

  function makeRuntime(spec) {
    state.counters.runtime += 1;
    return {
      name: `runtimes/mock-${state.counters.runtime}`,
      runtimeSpec: spec,
      version: 'mock',
      connectionInfo: {
        url: `http://127.0.0.1:${server.address().port}`,
        token: state.proxyToken,
        expireTime: new Date(Date.now() + 3600_000).toISOString(),
      },
    };
  }

  const tools = {
    get_subscription: () => ok({ name: 'subscription', tier: 'SUBSCRIPTION_TIER_FREE' }),

    list_runtime_specs: () =>
      ok({
        runtimeSpecs: [
          { key: { variant: 'VARIANT_CPU', accelerator: 'NONE', shape: 'SHAPE_STANDARD' }, eligible: true },
          // Decoy: higher-memory T4 the account is NOT eligible for. The upstream
          // omits `eligible` rather than sending false.
          { key: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_HIGHMEM' } },
          { key: { variant: 'VARIANT_GPU', accelerator: 'T4', shape: 'SHAPE_STANDARD' }, eligible: true },
          { key: { variant: 'VARIANT_GPU', accelerator: 'A100', shape: 'SHAPE_STANDARD' }, eligible: false },
        ],
      }),

    list_runtimes: () => ok({ runtimes: state.runtimes }),

    get_runtime: ({ name }) => {
      const runtime = runtimeByName(name);
      if (!runtime) return err('NOT_FOUND', 'runtime not found');
      // Simulate the runtime proxy issuing a fresh short-lived token.
      runtime.connectionInfo = {
        ...runtime.connectionInfo,
        token: state.proxyToken,
        expireTime: new Date(Date.now() + 3600_000).toISOString(),
      };
      return ok(runtime);
    },

    create_runtime: async ({ requestId, runtime, runtimeId }) => {
      const runtimeSpec = runtime?.runtimeSpec;
      state.createCalls += 1;
      state.createRequestIds.push(requestId);
      if (state.failCreate) {
        const failure = state.failCreate;
        state.failCreate = null;
        return err(failure, 'mock create failure');
      }
      await sleep(state.createDelayMs);
      if (requestId) {
        const existing = state.runtimes.find((item) => item.requestId === requestId);
        if (existing) return ok(existing);
      }
      const created = makeRuntime(runtimeSpec);
      if (runtimeId) created.name = `runtimes/${runtimeId}`;
      created.requestId = requestId;
      state.runtimes.push(created);
      return ok(created);
    },

    create_session: ({ parent, sessionId }) => {
      const id = sessionId || `sess-${++state.counters.session}`;
      const name = `${parent}/sessions/${id}`;
      if (!state.sessions.has(name)) {
        state.sessions.set(name, { name, runtime: parent, kernel: { count: 0, x: null } });
      }
      return ok({ name });
    },

    list_sessions: ({ parent }) =>
      ok({ sessions: [...state.sessions.keys()].filter((name) => name.startsWith(`${parent}/sessions/`)).map((name) => ({ name })) }),

    delete_session: ({ name }) => {
      state.sessions.delete(name);
      return ok({});
    },

    delete_runtime: ({ name }) => {
      state.runtimes = state.runtimes.filter((runtime) => runtime.name !== name);
      return ok({});
    },

    execute_code: async ({ code, session, runtime, executionId }) => {
      const sessionName =
        session || `${runtime}/sessions/sess-implicit-${++state.counters.session}`;
      if (!state.sessions.has(sessionName)) {
        state.sessions.set(sessionName, { name: sessionName, runtime: runtime || sessionName.split('/sessions/')[0], kernel: { count: 0, x: null } });
      }
      if (state.loseRuntimeOnExecute) {
        state.loseRuntimeOnExecute = false;
        state.runtimes = state.runtimes.filter((r) => r.name !== (runtime || sessionName.split('/sessions/')[0]));
        return err('NOT_FOUND', 'runtime stopped');
      }

      const existing = executionId ? state.executions.get(executionId) : null;
      if (existing) return existing.promise;

      const promise = (async () => {
        state.executeRuns += 1;
        const sleepMatch = /sleep:(\d+)/.exec(code);
        if (sleepMatch) await sleep(Number(sleepMatch[1]));
        const kernel = state.sessions.get(sessionName).kernel;
        if (code.includes('increment')) kernel.count += 1;
        if (code.includes('set_x:')) kernel.x = code.split('set_x:')[1].trim();
        const output = {
          stdout:
            code.includes('increment')
              ? `COUNT=${kernel.count}\n`
              : code.includes('get_x')
                ? `X=${kernel.x}\n`
                : 'OK\n',
          stderr: '',
          result: null,
          executionError: null,
          session: sessionName,
        };
        return ok(output);
      })();
      if (executionId) state.executions.set(executionId, { promise });
      return promise;
    },
  };

  app.post('/mcp', async (req, res) => {
    if (req.headers.authorization !== `Bearer ${state.token}`) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="https://accounts.google.com/"');
      res.status(401).json({ error: 'invalid_token' });
      return;
    }
    const { id, method, params } = req.body || {};
    if (method === 'initialize') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'StatelessServer', version: 'mock' },
        },
      });
      return;
    }
    if (method === 'tools/list') {
      res.json({
        jsonrpc: '2.0',
        id,
        result: {
          tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: 'object' } })),
        },
      });
      return;
    }
    if (method === 'tools/call') {
      const tool = tools[params?.name];
      if (!tool) {
        res.json({ jsonrpc: '2.0', id, result: err('NOT_FOUND', `unknown tool ${params?.name}`) });
        return;
      }
      try {
        const result = await tool(params.arguments || {});
        if (state.sseOnce) {
          state.sseOnce = false;
          res.setHeader('content-type', 'text/event-stream');
          res.send(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result: await result })}\n\n`);
          return;
        }
        res.json({ jsonrpc: '2.0', id, result: await result });
      } catch (error) {
        res.json({ jsonrpc: '2.0', id, result: err('INTERNAL', error.message) });
      }
      return;
    }
    res.status(400).json({ error: 'unsupported method' });
  });

  // Runtime file proxy: official semantics (base64 JSON PUT, raw GET + Range).
  app.use(async (req, res, next) => {
    const proxyToken = req.headers['x-colab-runtime-proxy-token'];
    if (!proxyToken || state.staleProxyTokens.has(proxyToken)) {
      res.status(404).type('text/plain').send('missing or expired token');
      return;
    }
    try {
      if (req.method === 'PUT' && req.path.startsWith('/api/contents/')) {
        const path = decodeURIComponent(req.path.slice('/api/contents/'.length));
        if (req.body.type === 'directory') {
          res.json({ type: 'directory', name: path });
          return;
        }
        if (req.body.type === 'file') {
          const bytes = Buffer.from(req.body.content || '', 'base64');
          state.uploads.push({ path, chunk: req.body.chunk, size: bytes.length });
          const current = state.files.get(path) || Buffer.alloc(0);
          if (!req.body.chunk || req.body.chunk === 1) state.files.set(path, bytes);
          else state.files.set(path, Buffer.concat([current, bytes]));
          res.json({ type: 'file', name: path, size: state.files.get(path).length });
          return;
        }
        res.status(400).json({ error: 'bad body' });
        return;
      }
      if (req.method === 'GET' && req.path.startsWith('/files/')) {
        const path = decodeURIComponent(req.path.slice('/files/'.length));
        const data = state.files.get(path);
        if (!data) {
          res.status(404).type('text/plain').send('not found');
          return;
        }
        const range = req.headers.range;
        if (range) {
          const match = /bytes=(\d+)-/.exec(range);
          const start = match ? Number(match[1]) : 0;
          const slice = data.subarray(start);
          res.status(206);
          res.setHeader('content-range', `bytes ${start}-${data.length - 1}/${data.length}`);
          res.send(slice);
          return;
        }
        res.send(data);
        return;
      }
      next();
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  return {
    state,
    url: `${baseUrl}/mcp`,
    fileBaseUrl: baseUrl,
    reset() {
      state.runtimes = [];
      state.sessions.clear();
      state.executions.clear();
      state.files.clear();
      state.uploads = [];
      state.createCalls = 0;
      state.createRequestIds = [];
      state.executeRuns = 0;
      state.failCreate = null;
      state.loseRuntimeOnExecute = false;
      state.staleProxyTokens.clear();
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
