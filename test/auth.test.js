import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { openDatabase } from '../src/db.js';
import { TokenStore } from '../src/auth/token-store.js';
import { GoogleAuth } from '../src/auth/google-oauth.js';
import { baseEnv, TEST_KEY } from './helpers.js';

function makeHarness({ tokens, refresh } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colab-auth-test-'));
  const config = loadConfig(
    baseEnv({
      GOOGLE_CLIENT_ID: 'client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'client-secret',
      DB_PATH: path.join(dir, 'state.db'),
      TRANSFER_ROOT: path.join(dir, 'transfers'),
    }),
  );
  const logger = createLogger({ level: 'silent' });
  const db = openDatabase(config.dbPath, logger);
  const tokenStore = new TokenStore({ db, key: TEST_KEY, logger });
  const calls = { token: 0, refresh: 0, revoke: 0, authUrl: null, getTokenArgs: null };

  const fake = {
    async generateCodeVerifierAsync() {
      return { codeVerifier: 'v'.repeat(43), codeChallenge: 'challenge-value' };
    },
    generateAuthUrl(options) {
      calls.authUrl = options;
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      if (this.oauthOptions?.clientId) url.searchParams.set('client_id', this.oauthOptions.clientId);
      for (const [key, value] of Object.entries(options)) {
        if (Array.isArray(value)) for (const item of value) url.searchParams.append(key, item);
        else url.searchParams.set(key, String(value));
      }
      return url.toString();
    },
    setCredentials(credentials) {
      this.credentials = credentials;
    },
    async getToken(args) {
      calls.token += 1;
      calls.getTokenArgs = args;
      return { tokens: tokens ?? { access_token: 'access-1', refresh_token: 'refresh-1', expiry_date: Date.now() + 3600_000, scope: 'https://www.googleapis.com/auth/colaboratory' } };
    },
    async refreshAccessToken() {
      calls.refresh += 1;
      if (refresh instanceof Error) throw refresh;
      return {
        credentials: refresh ?? {
          access_token: 'access-2',
          expiry_date: Date.now() + 3600_000,
          scope: 'https://www.googleapis.com/auth/colaboratory',
        },
      };
    },
    async revokeToken() {
      calls.revoke += 1;
    },
  };

  const auth = new GoogleAuth({
    config,
    db,
    tokenStore,
    logger,
    clientFactory: (options) => {
      fake.oauthOptions = options;
      return fake;
    },
  });
  return { dir, config, db, tokenStore, auth, fake, calls };
}

async function authorize(h) {
  const created = await h.auth.createAuthorizationUrl();
  const state = new URL(created.url).searchParams.get('state');
  await h.auth.handleCallback({ code: 'auth-code', state });
  return { created, state };
}

test('builds an offline PKCE consent URL and enforces single-use state', async () => {
  const h = makeHarness();
  try {
    const { created, state } = await authorize(h);
    const url = new URL(created.url);
    assert.equal(url.searchParams.get('access_type'), 'offline');
    assert.equal(url.searchParams.get('prompt'), 'consent');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('code_challenge'), 'challenge-value');
    assert.equal(url.searchParams.get('client_id'), 'client-id.apps.googleusercontent.com');
    assert.equal(url.searchParams.get('scope'), 'https://www.googleapis.com/auth/colaboratory');
    assert.ok(state.length >= 32);
    assert.equal(h.calls.getTokenArgs.redirect_uri, h.config.google.redirectUri);

    assert.throws(() => h.auth.consumeState(state), /already used/i);

    const unknown = h.auth.consumeState.bind(h.auth, 'z'.repeat(43));
    assert.throws(unknown, /Unknown or expired/i);
  } finally {
    h.db.close();
  }
});

test('stores tokens encrypted and never writes plaintext credentials', async () => {
  const h = makeHarness();
  try {
    await authorize(h);
    const loaded = h.tokenStore.load();
    assert.equal(loaded.access_token, 'access-1');
    assert.equal(loaded.refresh_token, 'refresh-1');

    const row = h.db.prepare('SELECT encrypted FROM oauth_tokens WHERE id = 1').get();
    assert.ok(!row.encrypted.includes('access-1'));
    assert.ok(!row.encrypted.includes('refresh-1'));
    assert.ok(!Buffer.from(row.encrypted, 'base64').includes(Buffer.from('access-1')));

    // The on-disk database must not contain the tokens either. Checkpoint WAL so
    // every committed page is in the main file.
    h.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const raw = fs.readFileSync(h.config.dbPath);
    assert.equal(raw.includes(Buffer.from('refresh-1')), false);
    assert.equal(raw.includes(Buffer.from('access-1')), false);
  } finally {
    h.db.close();
  }
});

test('refreshes expired access tokens once under concurrency', async () => {
  const h = makeHarness();
  try {
    await authorize(h);
    // Force expiry.
    const stored = h.tokenStore.load();
    h.tokenStore.save({ ...stored, expiry_date: Date.now() - 1000 });

    const [a, b] = await Promise.all([h.auth.getAccessToken(), h.auth.getAccessToken()]);
    assert.equal(a, 'access-2');
    assert.equal(b, 'access-2');
    assert.equal(h.calls.refresh, 1);
    assert.equal(h.tokenStore.load().access_token, 'access-2');
  } finally {
    h.db.close();
  }
});

test('treats invalid_grant as re-authorization required', async () => {
  const error = new Error('invalid_grant');
  error.response = { data: { error: 'invalid_grant' } };
  const h = makeHarness({ refresh: error });
  try {
    await authorize(h);
    const stored = h.tokenStore.load();
    h.tokenStore.save({ ...stored, expiry_date: Date.now() - 1000 });
    await assert.rejects(() => h.auth.getAccessToken(), (err) => err.code === 'GOOGLE_REAUTH_REQUIRED');
    assert.equal(h.auth.status().status, 'reauth_required');
  } finally {
    h.db.close();
  }
});

test('refuses callback without a refresh token and no prior grant', async () => {
  const h = makeHarness({
    tokens: { access_token: 'access-only', expiry_date: Date.now() + 3600_000 },
  });
  try {
    const created = await h.auth.createAuthorizationUrl();
    const state = new URL(created.url).searchParams.get('state');
    await assert.rejects(
      () => h.auth.handleCallback({ code: 'auth-code', state }),
      (err) => err.code === 'NO_REFRESH_TOKEN',
    );
    assert.equal(h.tokenStore.load(), null);
  } finally {
    h.db.close();
  }
});

test('keeps the previous refresh token when Google omits it on re-consent', async () => {
  const h = makeHarness();
  try {
    await authorize(h);
    h.fake.getToken = async () => ({
      tokens: { access_token: 'access-3', expiry_date: Date.now() + 3600_000, scope: 'https://www.googleapis.com/auth/colaboratory' },
    });
    const created = await h.auth.createAuthorizationUrl();
    const state = new URL(created.url).searchParams.get('state');
    await h.auth.handleCallback({ code: 'auth-code-2', state });
    assert.equal(h.tokenStore.load().refresh_token, 'refresh-1');
    assert.equal(h.tokenStore.load().access_token, 'access-3');
  } finally {
    h.db.close();
  }
});

test('revokes the Google grant and clears local credentials', async () => {
  const h = makeHarness();
  try {
    await authorize(h);
    await h.auth.revoke();
    assert.equal(h.calls.revoke, 1);
    assert.equal(h.tokenStore.load(), null);
  } finally {
    h.db.close();
  }
});

test('reports OAUTH_NOT_CONFIGURED without client credentials', async () => {
  const h = makeHarness();
  try {
    const unconfigured = new GoogleAuth({
      config: { ...h.config, google: { ...h.config.google, configured: false } },
      db: h.db,
      tokenStore: h.tokenStore,
      logger: createLogger({ level: 'silent' }),
      clientFactory: () => h.fake,
    });
    await assert.rejects(() => unconfigured.createAuthorizationUrl(), (err) => err.code === 'OAUTH_NOT_CONFIGURED');
  } finally {
    h.db.close();
  }
});
