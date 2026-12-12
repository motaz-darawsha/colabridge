# Google Cloud and OAuth setup

Colabridge authenticates to Google with OAuth 2.0. One Google account — the one
that owns the Colab subscription — authorizes the gateway once. From then on the
gateway stores an encrypted refresh token and refreshes access tokens itself.

Official references:

- <https://developers.google.com/colab/api/reference/mcp>
- <https://docs.cloud.google.com/mcp/enable-disable-mcp-servers>
- <https://docs.cloud.google.com/mcp/set-up-authentication-mcp-servers>
- <https://developers.google.com/identity/protocols/oauth2/web-server>

---

## 1. Create a project

1. Open <https://console.cloud.google.com/>.
2. Create a project (for example `colabridge`) or select an existing one.
3. Stay signed in as the Google account that owns the Colab subscription.

## 2. Enable the Colab API

Console: **APIs & Services → Library → Colab API → Enable**.

Or:

```bash
gcloud config set project YOUR_PROJECT_ID
gcloud services enable colab.googleapis.com
```

The MCP endpoint is `https://colaboratory.googleapis.com/mcp` served by
`colab.googleapis.com`.

## 3. Configure the consent screen

1. **APIs & Services → OAuth consent screen** (Google Auth Platform).
2. User type: **External**, unless you have a Workspace and prefer Internal.
3. Fill in app name, support email, developer contact.
4. **Data access → Scopes → Add**:
   `https://www.googleapis.com/auth/colaboratory`
5. **Audience → Test users**: add the exact Colab-owning account.
6. **Publish the app** when you are ready.

> [!IMPORTANT]
> In **Testing** mode Google expires refresh tokens after **7 days**. The
> gateway will start returning `GOOGLE_REAUTH_REQUIRED` every week. Publishing
> (or using an Internal Workspace app) removes that expiry. An unverified app
> shows a warning you can dismiss with *Advanced → Go to (unsafe)*; that is
> expected for a personal single-user app.

## 4. Create the OAuth client

### Web application client (public HTTPS callback)

1. **APIs & Services → Credentials → Create credentials → OAuth client ID**.
2. Application type: **Web application**.
3. Authorized redirect URI — exactly one of:

   ```
   https://colab.example.com/oauth/google/callback
   http://127.0.0.1:8787/oauth/google/callback     # localhost only
   ```

   No trailing slash, no query string. The scheme, host, port and path must
   match `GOOGLE_REDIRECT_URI` byte for byte.

4. Copy the client ID and secret into the env file.

### Desktop client (no public callback)

Use this for private IP, NAT, or any host that cannot receive a Google
redirect. No redirect URI needs to be registered.

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

The helper listens on `http://127.0.0.1:8765/oauth/callback`, prints an
authorization URL, and prints a `GOOGLE_REFRESH_TOKEN` when you approve. Paste
it into the env file; the gateway imports it on startup and you can remove the
line afterwards if you prefer.

## 5. First authorization

**With the gateway already running** (web client, public URL):

```bash
npm run google:authorize
```

It calls the loopback-only admin endpoint and prints a URL. Open it as the
Colab-owning account and approve the scope; Google redirects to
`/oauth/google/callback`, the gateway stores the grant, and the browser lands on
`/oauth/google/done`.

**Without a public callback**: use `npm run google:token` as above.

## 6. Verify

```bash
npm run healthcheck
npm run smoke -- --call colab_status --args '{"refresh":true}'
```

`colab_status` should report `"authorized": true` and your subscription tier.

## What gets stored

| Value | Where | Protection |
| --- | --- | --- |
| Access token | SQLite `oauth_tokens` | AES-256-GCM, AAD-bound |
| Refresh token | SQLite `oauth_tokens` | same |
| Scope, expiry | SQLite `oauth_tokens` | same |
| PKCE verifier | SQLite `oauth_states` | encrypted, hashed state, 10 min TTL |
| Client secret | env file | filesystem permissions |

The encryption key is `CREDENTIAL_ENCRYPTION_KEY`, kept in the environment. A
copy of `state.db` alone cannot be used to call Colab.

## Revoking

```bash
curl -s -X POST http://127.0.0.1:8787/admin/google/revoke \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq
```

Or remove the grant at <https://myaccount.google.com/permissions>. The next
tool call returns `GOOGLE_REAUTH_REQUIRED`; authorize again.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `redirect_uri_mismatch` | URI differs from the console entry | Match exactly, including scheme, port and path |
| `access_denied` | Account is not a test user | Add it under Audience → Test users, or publish the app |
| `invalid_client` | Wrong client ID/secret or wrong client type | Re-copy; Desktop and Web clients are not interchangeable for a given flow |
| No refresh token returned | A grant already existed | Revoke at myaccount.google.com/permissions, authorize again |
| `GOOGLE_REAUTH_REQUIRED` every 7 days | Consent screen in Testing | Publish the app |
| `PERMISSION_DENIED` from Colab | Account cannot use the requested accelerator | Check `colab_status`; the gateway only picks eligible specs |
| `The caller does not have permission` | Same as above | Same |

See also [troubleshooting](troubleshooting.md).
