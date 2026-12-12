import http from 'node:http';
import { mkdirSync, chmodSync } from 'node:fs';

import { loadConfig, loadEnv } from './config.js';
import { createLogger } from './logger.js';
import { openDatabase, now, getMeta, setMeta } from './db.js';
import { TokenStore } from './auth/token-store.js';
import { GoogleAuth } from './auth/google-oauth.js';
import { ColabMcpClient } from './upstream/colab-client.js';
import { RuntimeManager } from './runtime/manager.js';
import { FileTransfer } from './runtime/files.js';
import { createHttpApp } from './mcp/http.js';

async function main() {
  process.umask(0o027);
  const envFile = loadEnv();
  const config = loadConfig();
  const logger = createLogger({ level: config.logLevel });

  mkdirSync(config.transferRoot, { recursive: true, mode: 0o750 });
  try {
    chmodSync(config.transferRoot, 0o750);
  } catch {
    // best effort
  }

  const db = openDatabase(config.dbPath, logger);
  const tokenStore = new TokenStore({ db, key: config.encryptionKey, logger });
  const googleAuth = new GoogleAuth({ config, db, tokenStore, logger });
  try {
    await googleAuth.seedFromEnv();
  } catch (error) {
    logger.error(
      { err: error.message },
      'failed to import GOOGLE_REFRESH_TOKEN; finish authorization before calling Colab tools',
    );
  }

  const client = new ColabMcpClient({
    url: config.upstream.url,
    getAccessToken: (options) => googleAuth.getAccessToken(options),
    logger,
    timeoutMs: config.upstream.timeoutMs,
    maxConcurrency: config.upstream.maxConcurrency,
  });

  const manager = new RuntimeManager({ config, db, client, logger });
  const files = new FileTransfer({
    config,
    db,
    logger,
    client,
    getConnectionInfo: (runtimeName, options) => manager.getConnectionInfo(runtimeName, options),
  });

  // Startup recovery: never creates or deletes Colab resources. Existing
  // runtimes, sessions, executions and pending creates are read from SQLite so
  // they can be resumed by the next tool call.
  const startup = now();
  setMeta(db, 'last_startup_at', startup);
  const running = db.prepare(`SELECT execution_id, session_name FROM executions WHERE status = 'running'`).all();
  const pendingCreates = db.prepare(`SELECT request_id FROM create_requests WHERE status = 'pending'`).all();
  const prunedLeases = manager.pruneLeases();
  const retentionCutoff = now() - config.limits.auditRetentionDays * 86400000;
  db.prepare('DELETE FROM audit WHERE ts < ?').run(retentionCutoff);
  // Executions retain the code needed to reattach a running job. Completed and
  // failed rows (and their code) are pruned with the audit retention window.
  const prunedExecutions = db
    .prepare(`DELETE FROM executions WHERE status IN ('completed', 'failed') AND updated_at < ?`)
    .run(retentionCutoff).changes;

  logger.info(
    {
      env_file: envFile,
      db: config.dbPath,
      transfer_root: config.transferRoot,
      oauth_configured: config.google.configured,
      oauth_authorized: googleAuth.status().authorized,
      recoverable_executions: running.length,
      pending_creates: pendingCreates.length,
      expired_leases_pruned: prunedLeases,
      expired_executions_pruned: prunedExecutions,
      previous_startup: getMeta(db, 'last_startup_at_previous'),
    },
    'starting Colabridge',
  );
  setMeta(db, 'last_startup_at_previous', startup);
  for (const row of running) {
    logger.info({ execution_id: row.execution_id, session: row.session_name }, 'execution persisted across restart; reattach available');
  }

  const { app } = createHttpApp({ config, db, logger, manager, files, googleAuth, client });
  const server = http.createServer(app);
  server.keepAliveTimeout = 70000;
  server.headersTimeout = 75000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  logger.info(
    { host: config.host, port: config.port, mcp_path: config.mcpPath, public_url: config.publicBaseUrl + config.mcpPath },
    'Colabridge listening',
  );

  const shutdown = (signal) => {
    logger.info({ signal }, 'shutting down');
    server.close(() => {
      try {
        db.close();
      } catch {
        // ignore
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 15000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error) => {
  // Logger may not exist yet; write a single structured line to stderr.
  console.error(JSON.stringify({ level: 'fatal', msg: 'startup failed', error: error.message, stack: error.stack }));
  process.exit(1);
});
