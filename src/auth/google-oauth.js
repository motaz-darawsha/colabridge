import { OAuth2Client } from 'google-auth-library';
import { AuthError, AppError } from '../errors.js';
import { decryptJson, encryptJson, randomToken, sha256 } from '../crypto.js';
import { now, withTransaction } from '../db.js';

const VERIFIER_AAD_PREFIX = 'colabridge/oauth-state/v1:';
const STATE_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 120 * 1000;

export class GoogleAuth {
  constructor({ config, db, tokenStore, logger, clientFactory }) {
    this.config = config;
    this.db = db;
    this.tokenStore = tokenStore;
    this.logger = logger;
    this.clientFactory =
      clientFactory ||
      ((options) => new OAuth2Client(options));
    this.refreshInFlight = null;
  }

  ensureConfigured() {
    if (!this.config.google.configured) {
      throw new AppError(
        'OAUTH_NOT_CONFIGURED',
        'Google OAuth client credentials are not configured (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET)',
        { httpStatus: 503 },
      );
    }
  }

  newClient() {
    this.ensureConfigured();
    return this.clientFactory({
      clientId: this.config.google.clientId,
      clientSecret: this.config.google.clientSecret,
      redirectUri: this.config.google.redirectUri,
    });
  }

  /**
   * Imports an offline grant from GOOGLE_REFRESH_TOKEN when the database has no
   * credentials yet. This lets a deployment without a public HTTPS callback
   * (private IP, home lab, air-gapped host) use the loopback helper once and
   * then only store the refresh token on the server.
   */
  async seedFromEnv() {
    const refreshToken = this.config.google.refreshToken;
    if (!refreshToken) return { seeded: false, reason: 'GOOGLE_REFRESH_TOKEN is not set' };
    const existing = this.tokenStore.load();
    if (existing?.refresh_token) return { seeded: false, reason: 'credentials already stored' };

    this.ensureConfigured();
    const client = this.newClient();
    client.setCredentials({ refresh_token: refreshToken });
    const { credentials } = await client.refreshAccessToken();
    if (!credentials?.access_token) throw new Error('Google refresh returned no access token');

    this.tokenStore.save(
      { ...credentials, refresh_token: credentials.refresh_token || refreshToken },
      { scopes: this.config.google.scopes.join(' ') },
    );
    this.logger.info({ expiresAt: credentials.expiry_date }, 'Google refresh token imported from environment');
    return { seeded: true };
  }

  async createAuthorizationUrl() {
    this.ensureConfigured();
    const client = this.newClient();
    const state = randomToken(32);
    const stateHash = sha256(state);
    const { codeVerifier, codeChallenge } = await client.generateCodeVerifierAsync();
    const createdAt = now();
    const expiresAt = createdAt + STATE_TTL_MS;

    this.db.prepare('DELETE FROM oauth_states WHERE expires_at < ? OR used_at IS NOT NULL').run(createdAt);
    this.db
      .prepare(
        `INSERT INTO oauth_states(state_hash, encrypted_verifier, redirect_uri, created_at, expires_at)
         VALUES(?, ?, ?, ?, ?)`,
      )
      .run(
        stateHash,
        encryptJson(this.config.encryptionKey, { codeVerifier }, VERIFIER_AAD_PREFIX + stateHash),
        this.config.google.redirectUri,
        createdAt,
        expiresAt,
      );

    const url = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: true,
      scope: this.config.google.scopes,
      state,
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
    });

    this.logger.info({ expiresAt: new Date(expiresAt).toISOString() }, 'Google authorization URL created');
    return { url, expires_at: new Date(expiresAt).toISOString() };
  }

  consumeState(state) {
    if (!state || typeof state !== 'string' || state.length < 32) {
      throw new AppError('INVALID_STATE', 'Missing OAuth state', { httpStatus: 400 });
    }
    const stateHash = sha256(state);
    const row = withTransaction(this.db, () => {
      const found = this.db
        .prepare(
          `SELECT state_hash, encrypted_verifier, redirect_uri, expires_at, used_at
           FROM oauth_states WHERE state_hash = ?`,
        )
        .get(stateHash);
      if (!found) return null;
      if (found.used_at) return { ...found, alreadyUsed: true };
      if (found.expires_at < now()) return { ...found, expired: true };
      this.db.prepare('UPDATE oauth_states SET used_at = ? WHERE state_hash = ?').run(now(), stateHash);
      return found;
    });
    if (!row) throw new AppError('INVALID_STATE', 'Unknown or expired OAuth state', { httpStatus: 400 });
    if (row.alreadyUsed) throw new AppError('INVALID_STATE', 'OAuth state already used', { httpStatus: 400 });
    if (row.expired) throw new AppError('INVALID_STATE', 'OAuth state expired; start again', { httpStatus: 400 });
    return {
      verifier: decryptJson(
        this.config.encryptionKey,
        row.encrypted_verifier,
        VERIFIER_AAD_PREFIX + stateHash,
      ).codeVerifier,
      redirectUri: row.redirect_uri,
    };
  }

  async handleCallback({ code, state, error }) {
    if (error) throw new AppError('OAUTH_DENIED', `Google authorization failed: ${error}`, { httpStatus: 400 });
    if (!code) throw new AppError('INVALID_REQUEST', 'Missing authorization code', { httpStatus: 400 });
    const { verifier, redirectUri } = this.consumeState(state);

    const client = this.newClient();
    let tokens;
    try {
      const response = await client.getToken({ code, codeVerifier: verifier, redirect_uri: redirectUri });
      tokens = response.tokens;
    } catch (err) {
      const message = err?.response?.data?.error_description || err?.message || 'token exchange failed';
      this.logger.error({ err: message }, 'Google authorization code exchange failed');
      throw new AppError('OAUTH_EXCHANGE_FAILED', `Google token exchange failed: ${message}`, {
        httpStatus: 400,
      });
    }

    if (!tokens?.access_token) {
      throw new AppError('OAUTH_EXCHANGE_FAILED', 'Google did not return an access token', { httpStatus: 400 });
    }

    if (!tokens.refresh_token) {
      const existing = this.tokenStore.load();
      if (existing?.refresh_token) {
        tokens.refresh_token = existing.refresh_token;
      } else {
        throw new AppError(
          'NO_REFRESH_TOKEN',
          'Google did not return a refresh token. Revoke the app grant in your Google Account and authorize again with prompt=consent.',
          { httpStatus: 400 },
        );
      }
    }

    this.tokenStore.save(tokens, { scopes: tokens.scope });
    this.logger.info(
      { scopes: tokens.scope, expiry: tokens.expiry_date },
      'Google OAuth authorization stored',
    );
    return this.tokenStore.status();
  }

  /**
   * Returns a valid Google access token. Refreshes automatically and keeps a
   * single in-flight refresh to avoid stampedes when several tool calls start
   * at the same time.
   */
  async getAccessToken({ forceRefresh = false } = {}) {
    const tokens = this.tokenStore.load();
    if (!tokens?.access_token) {
      throw new AuthError(
        'Google account is not authorized yet. Run the authorization flow (docs/google-cloud-setup.md) or set GOOGLE_REFRESH_TOKEN.',
        'GOOGLE_REAUTH_REQUIRED',
      );
    }

    if (
      !forceRefresh &&
      tokens.access_token &&
      tokens.expiry_date &&
      tokens.expiry_date > now() + REFRESH_SKEW_MS
    ) {
      return tokens.access_token;
    }

    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      const client = this.newClient();
      client.setCredentials(tokens);
      try {
        const { credentials } = await client.refreshAccessToken();
        if (!credentials?.access_token) throw new Error('refresh returned no access token');
        const merged = {
          ...tokens,
          ...credentials,
          refresh_token: credentials.refresh_token || tokens.refresh_token,
        };
        this.tokenStore.updateAfterRefresh(merged);
        this.tokenStore.markRefresh();
        this.logger.info(
          { expiresAt: merged.expiry_date ? new Date(merged.expiry_date).toISOString() : null },
          'Google access token refreshed',
        );
        return merged.access_token;
      } catch (err) {
        const googleError =
          err?.response?.data?.error || err?.message || 'refresh failed';
        if (googleError === 'invalid_grant') {
          this.tokenStore.markReauthRequired('invalid_grant during refresh');
          this.logger.error('Google refresh token is invalid; re-authorization is required');
          throw new AuthError(
            'Google authorization expired or was revoked. Re-run the authorization flow (docs/google-cloud-setup.md).',
            'GOOGLE_REAUTH_REQUIRED',
          );
        }
        this.logger.error({ err: googleError }, 'Google access token refresh failed');
        throw new AppError('GOOGLE_REFRESH_FAILED', `Google token refresh failed: ${googleError}`, {
          httpStatus: 502,
          retryable: true,
        });
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  async revoke() {
    const tokens = this.tokenStore.load();
    if (!tokens?.refresh_token) {
      this.tokenStore.clear();
      return { revoked: true, note: 'No stored refresh token' };
    }
    const client = this.newClient();
    try {
      await client.revokeToken(tokens.refresh_token);
    } catch (err) {
      this.logger.warn({ err: err.message }, 'Google token revocation request failed; clearing local credentials');
    } finally {
      this.tokenStore.clear();
    }
    return { revoked: true };
  }

  status() {
    return {
      configured: this.config.google.configured,
      redirect_uri: this.config.google.redirectUri,
      scopes: this.config.google.scopes,
      ...this.tokenStore.status(),
    };
  }
}

export { STATE_TTL_MS };
