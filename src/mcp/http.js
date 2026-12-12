import express from 'express';
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';

import { AuthError } from '../errors.js';
import { constantTimeEqual, randomToken } from '../crypto.js';
import { TokenBucket } from '../util/rate-limit.js';
import { buildMcpServer } from './tools.js';

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isLoopback(req) {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  if (hostHeader.startsWith('[')) {
    const end = hostHeader.indexOf(']');
    return end === -1 ? hostHeader : hostHeader.slice(0, end + 1);
  }
  return hostHeader.split(':')[0].toLowerCase();
}

function extractBearer(req) {
  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : '';
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:42rem;margin:4rem auto;padding:0 1.25rem;line-height:1.6;color:#111}h1{font-size:1.4rem}code{background:#f2f2f2;padding:.15rem .35rem;border-radius:.25rem}</style>
</head><body><h1>${escapeHtml(title)}</h1>${body}</body></html>`;
}

export function createHttpApp({ config, db, logger, manager, files, googleAuth, client }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy ? 1 : false);

  const generalLimiter = new TokenBucket({
    perMinute: config.limits.rateLimitPerMinute,
    burst: Math.max(2, Math.ceil(config.limits.rateLimitPerMinute / 2)),
  });
  const executeLimiter = new TokenBucket({
    perMinute: config.limits.executeRateLimitPerMinute,
    burst: Math.max(2, Math.ceil(config.limits.executeRateLimitPerMinute / 2)),
  });

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    const requested = req.headers['x-request-id'];
    const correlationId =
      typeof requested === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(requested) ? requested : randomToken(12);
    req.correlationId = correlationId;
    res.setHeader('X-Request-Id', correlationId);
    next();
  });

  app.use((req, res, next) => {
    const startedAt = Date.now();
    res.on('finish', () => {
      logger.info(
        {
          correlation_id: req.correlationId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Date.now() - startedAt,
          ip: clientIp(req),
        },
        'http request',
      );
    });
    next();
  });

  // Host / HTTPS / Origin guards. These do not replace the TLS proxy; they make
  // misconfiguration fail closed if the app is ever exposed directly.
  app.use((req, res, next) => {
    const host = hostnameOf(req.headers.host);
    if (!host || !config.allowedHosts.map((h) => h.toLowerCase()).includes(host)) {
      res.status(421).type('text/plain').send('Misdirected request');
      return;
    }
    if (config.requireHttps && !req.secure && !isLoopback(req)) {
      res.status(403).type('text/plain').send('HTTPS is required');
      return;
    }
    const origin = req.headers.origin;
    if (origin) {
      let originHost;
      try {
        originHost = new URL(origin).hostname.toLowerCase();
      } catch {
        res.status(403).json({ error: 'invalid_origin' });
        return;
      }
      const allowed = config.allowedOrigins.some((entry) => {
        const normalized = entry.toLowerCase();
        return originHost === normalized || (normalized.startsWith('*.') && originHost.endsWith(normalized.slice(1)));
      });
      if (!allowed) {
        res.status(403).json({ error: 'origin_not_allowed' });
        return;
      }
    }
    next();
  });

  const requireBearer = (req, res, next) => {
    const provided = extractBearer(req);
    let valid = false;
    for (const token of config.authTokens) {
      if (constantTimeEqual(provided, token)) valid = true;
    }
    if (!valid) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="colabridge"');
      res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
      return;
    }
    req.tokenFingerprint = provided.slice(-8);
    next();
  };

  const requireAdmin = (req, res, next) => {
    if (!isLoopback(req)) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    const provided = extractBearer(req);
    if (!constantTimeEqual(provided, config.adminToken)) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="colabridge-admin"');
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  const rateLimit = (limiter, scope) => (req, res, next) => {
    const key = `${scope}:${req.tokenFingerprint || clientIp(req)}`;
    const result = limiter.check(key);
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));
    if (!result.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(result.retryAfterMs / 1000))));
      res.status(429).json({ error: 'rate_limited', retry_after_ms: result.retryAfterMs });
      return;
    }
    next();
  };

  // ------------------------------------------------------------------ health

  app.get('/health/live', (_req, res) => {
    res.json({ status: 'ok', uptime_s: Math.round(process.uptime()), pid: process.pid });
  });

  app.get('/health/ready', (req, res) => {
    const reasons = [];
    try {
      db.prepare('SELECT 1 AS ok').get();
    } catch (error) {
      reasons.push(`database: ${error.message}`);
    }
    const oauth = googleAuth.status();
    if (!oauth.configured) reasons.push('google oauth client is not configured');
    if (!oauth.authorized) reasons.push(`google account is not authorized (${oauth.status})`);
    const body = {
      status: reasons.length ? 'not_ready' : 'ready',
      oauth: { configured: oauth.configured, authorized: oauth.authorized, status: oauth.status },
      upstream: {
        last_success_at: client.lastSuccessAt ? new Date(client.lastSuccessAt).toISOString() : null,
        last_error: client.lastError,
      },
      reasons,
      checked_at: new Date().toISOString(),
    };
    res.status(reasons.length ? 503 : 200).json(body);
  });

  // ------------------------------------------------------------- MCP endpoint

  const jsonParser = express.json({ limit: config.maxRequestBody, type: ['application/json', 'application/*+json'] });

  app.post(config.mcpPath, requireBearer, rateLimit(generalLimiter, 'mcp'), jsonParser, async (req, res) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const method = req.body.method;
    if (method === 'tools/call') {
      const tool = req.body.params?.name;
      const execTools = new Set([
        'execute_code',
        'colab_execute',
        'colab_reattach_execution',
        'create_runtime',
        'colab_ensure_runtime',
      ]);
      if (execTools.has(tool)) {
        const limited = executeLimiter.check(`exec:${req.tokenFingerprint}`);
        if (!limited.allowed) {
          res.setHeader('Retry-After', String(Math.max(1, Math.ceil(limited.retryAfterMs / 1000))));
          res.status(429).json({ jsonrpc: '2.0', id: req.body.id ?? null, error: { code: -32002, message: 'Execution rate limit exceeded' } });
          return;
        }
      }
    }

    const server = buildMcpServer({
      config,
      db,
      logger,
      manager,
      files,
      googleAuth,
      correlationId: req.correlationId,
    });
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: false,
      retryInterval: 5000,
    });

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      Promise.resolve(transport.close()).catch(() => {});
    };
    res.on('close', close);

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logger.error(
        { correlation_id: req.correlationId, err: error.message, code: error.code },
        'MCP request failed',
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          id: req.body?.id ?? null,
          error: { code: -32603, message: 'Internal server error' },
        });
      } else {
        res.end();
      }
    }
  });

  app.get(config.mcpPath, (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).type('text/plain').send('Method Not Allowed');
  });
  app.delete(config.mcpPath, (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).type('text/plain').send('Method Not Allowed');
  });

  // ------------------------------------------------------------------- OAuth

  app.get('/oauth/google/callback', async (req, res) => {
    try {
      await googleAuth.handleCallback({
        code: typeof req.query.code === 'string' ? req.query.code : undefined,
        state: typeof req.query.state === 'string' ? req.query.state : undefined,
        error: typeof req.query.error === 'string' ? req.query.error : undefined,
      });
      res.redirect(303, '/oauth/google/done');
    } catch (error) {
      logger.error({ correlation_id: req.correlationId, code: error.code }, 'Google OAuth callback failed');
      res
        .status(error?.httpStatus || 400)
        .type('html')
        .send(
          page(
            'Google authorization failed',
            `<p>${escapeHtml(error?.message || 'Unknown error')}</p><p>Run <code>npm run google:authorize</code> on the VPS to start a new authorization flow.</p>`,
          ),
        );
    }
  });

  app.get('/oauth/google/done', (_req, res) => {
    res.type('html').send(
      page(
        'Google account connected',
        '<p>The Colab gateway now stores an encrypted offline refresh token. You can close this window.</p><p>Verify with <code>curl -s http://127.0.0.1:8787/health/ready</code> on the gateway host.</p>',
      ),
    );
  });

  // ------------------------------------------------------------------- admin
  // Localhost only; nginx never proxies /admin.

  app.post('/admin/google/authorize', requireAdmin, async (req, res) => {
    try {
      res.json(await googleAuth.createAuthorizationUrl());
    } catch (error) {
      res.status(error?.httpStatus || 500).json({ error: error.code || 'ERROR', message: error.message });
    }
  });

  app.get('/admin/google/status', requireAdmin, (_req, res) => {
    res.json(googleAuth.status());
  });

  app.post('/admin/google/revoke', requireAdmin, async (_req, res) => {
    try {
      res.json(await googleAuth.revoke());
    } catch (error) {
      res.status(error?.httpStatus || 500).json({ error: error.code || 'ERROR', message: error.message });
    }
  });

  app.get('/admin/status', requireAdmin, async (req, res) => {
    const counts = {
      runtimes: db.prepare('SELECT COUNT(*) AS n FROM runtimes').get().n,
      sessions: db.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE status = 'active'`).get().n,
      running_executions: db.prepare(`SELECT COUNT(*) AS n FROM executions WHERE status = 'running'`).get().n,
      active_leases: db.prepare('SELECT COUNT(*) AS n FROM leases WHERE expires_at > ?').get(Date.now()).n,
      pending_creates: db.prepare(`SELECT COUNT(*) AS n FROM create_requests WHERE status = 'pending'`).get().n,
    };
    const lastAudit = db
      .prepare('SELECT ts, tool, status, duration_ms FROM audit ORDER BY id DESC LIMIT 20')
      .all();
    let status = null;
    if (req.query.refresh === 'true') {
      status = await manager.status({ refresh: true, correlationId: req.correlationId }).catch((e) => ({
        upstream_error: { code: e.code, message: e.message },
      }));
    }
    res.json({
      oauth: googleAuth.status(),
      counts,
      recent_audit: lastAudit,
      status,
      upstream: {
        last_success_at: client.lastSuccessAt ? new Date(client.lastSuccessAt).toISOString() : null,
        last_error: client.lastError,
      },
    });
  });

  app.get('/admin/sessions', requireAdmin, (_req, res) => {
    const rows = db
      .prepare('SELECT name, runtime_name, purpose, status, last_used_at FROM sessions ORDER BY last_used_at DESC LIMIT 100')
      .all();
    res.json({ sessions: rows });
  });

  app.get('/admin/executions/:id', requireAdmin, (req, res) => {
    const row = db
      .prepare('SELECT execution_id, session_name, runtime_name, status, error, attempts, created_at, updated_at, finished_at FROM executions WHERE execution_id = ?')
      .get(req.params.id);
    if (!row) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(row);
  });

  // ----------------------------------------------------------- error handling

  app.use((req, res) => {
    res.status(404).type('text/plain').send('Not found');
  });

  app.use((error, req, res, _next) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error?.type === 'entity.too.large') {
      res.status(413).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } });
      return;
    }
    if (error instanceof SyntaxError && 'body' in error) {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    logger.error({ correlation_id: req.correlationId, err: error?.message }, 'unhandled HTTP error');
    res.status(500).type('text/plain').send('Internal server error');
  });

  return { app, generalLimiter, executeLimiter };
}
