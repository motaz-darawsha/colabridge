#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig, loadEnv } from '../src/config.js';

function fail(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

try {
  const envFile = loadEnv();
  const config = loadConfig();
  const base = `http://127.0.0.1:${config.port}`;

  // `systemctl restart` returns just before the app is listening. Wait briefly
  // so `restart && google:authorize` works without a race.
  let alive = false;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      const probe = await fetch(`${base}/health/live`, { signal: AbortSignal.timeout(1500) });
      if (probe.ok) {
        alive = true;
        break;
      }
    } catch {
      // not listening yet
    }
    await sleep(500);
  }
  if (!alive) fail(`gateway is not listening on ${base}; check: systemctl status colabridge (or colab-mcp)`);

  const response = await fetch(`${base}/admin/google/authorize`, {
    method: 'POST',
    headers: { authorization: `Bearer ${config.adminToken}` },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (body.error === 'OAUTH_NOT_CONFIGURED') {
      fail(
        'Google OAuth credentials are empty. Put GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in ' +
          `${envFile || '/etc/colabridge/colabridge.env'}, then: systemctl restart colabridge`,
      );
    }
    fail(body.message || `gateway returned HTTP ${response.status}`);
  }
  console.log('');
  console.log('Open this URL in a browser signed in to the Google account that owns the Colab subscription:');
  console.log('');
  console.log(body.url);
  console.log('');
  console.log(`This one-time link expires at ${body.expires_at}.`);
  if (envFile) console.log(`Configuration loaded from ${envFile}.`);
  console.log('After consent, Google redirects to /oauth/google/callback and the gateway stores an encrypted refresh token.');
} catch (error) {
  fail(error.message);
}
