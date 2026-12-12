import { decryptJson, encryptJson } from '../crypto.js';
import { now } from '../db.js';

const AAD = 'colabridge/oauth-tokens/v1';
// AAD used by releases before the project was renamed. Kept so existing
// databases can migrate without asking the user to authorize Google again.
const LEGACY_AAD = 'colab-mcp/oauth-tokens/v1';

export class TokenStore {
  constructor({ db, key, logger }) {
    this.db = db;
    this.key = key;
    this.logger = logger;
  }

  save(tokens, { scopes } = {}) {
    const sanitized = {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      scope: tokens.scope ?? scopes,
      token_type: tokens.token_type ?? 'Bearer',
      expiry_date: tokens.expiry_date ?? null,
      id_token: tokens.id_token,
    };
    if (!sanitized.access_token) throw new Error('Refusing to store credentials without an access token');
    const encrypted = encryptJson(this.key, sanitized, AAD);
    const ts = now();
    this.db
      .prepare(
        `INSERT INTO oauth_tokens(id, encrypted, scopes, token_type, expiry_date, status, updated_at, last_error)
         VALUES(1, ?, ?, ?, ?, 'active', ?, NULL)
         ON CONFLICT(id) DO UPDATE SET
           encrypted = excluded.encrypted,
           scopes = excluded.scopes,
           token_type = excluded.token_type,
           expiry_date = excluded.expiry_date,
           status = 'active',
           updated_at = excluded.updated_at,
           last_error = NULL`,
      )
      .run(
        encrypted,
        sanitized.scope ?? '',
        sanitized.token_type,
        sanitized.expiry_date ?? null,
        ts,
      );
    return sanitized;
  }

  load() {
    const row = this.db.prepare('SELECT encrypted, status FROM oauth_tokens WHERE id = 1').get();
    if (!row) return null;
    if (row.status === 'revoked') return null;
    try {
      return decryptJson(this.key, row.encrypted, AAD);
    } catch (error) {
      try {
        const legacy = decryptJson(this.key, row.encrypted, LEGACY_AAD);
        this.save(legacy);
        this.logger.info('migrated stored Google credentials to the current encryption context');
        return legacy;
      } catch {
        this.logger.error({ err: error.message }, 'failed to decrypt stored Google credentials');
        throw new Error('Stored Google credentials are unreadable; re-authorization is required');
      }
    }
  }

  updateAfterRefresh(tokens) {
    const current = this.load() || {};
    return this.save(
      {
        ...current,
        ...tokens,
        refresh_token: tokens.refresh_token || current.refresh_token,
      },
      { scopes: tokens.scope || current.scope },
    );
  }

  markReauthRequired(message) {
    this.db
      .prepare(
        `UPDATE oauth_tokens SET status = 'reauth_required', last_error = ?, updated_at = ? WHERE id = 1`,
      )
      .run(String(message || 're-authorization required').slice(0, 500), now());
  }

  markRefresh(at = now()) {
    this.db
      .prepare(`UPDATE oauth_tokens SET last_refresh_at = ?, status = 'active', last_error = NULL WHERE id = 1`)
      .run(at);
  }

  clear() {
    this.db.prepare('DELETE FROM oauth_tokens WHERE id = 1').run();
  }

  status() {
    const row = this.db
      .prepare(
        `SELECT status, scopes, expiry_date, updated_at, last_refresh_at, last_error
         FROM oauth_tokens WHERE id = 1`,
      )
      .get();
    if (!row) return { authorized: false, status: 'not_authorized' };
    return {
      authorized: row.status === 'active',
      status: row.status,
      scopes: row.scopes || '',
      access_token_expires_at: row.expiry_date ? new Date(row.expiry_date).toISOString() : null,
      updated_at: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      last_refresh_at: row.last_refresh_at ? new Date(row.last_refresh_at).toISOString() : null,
      last_error: row.last_error || null,
    };
  }
}
