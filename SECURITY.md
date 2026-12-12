# Security policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 1.x     | yes       |

## Reporting a vulnerability

Please use GitHub's private reporting:

**https://github.com/motaz-darawsha/colabridge/security/advisories/new**

Do not open a public issue. Include the version or commit, deployment shape,
reproduction steps and impact. You should get a response within a few days.

## What Colabridge stores

- **Google OAuth credentials**: access token, refresh token, scope and expiry,
  encrypted with AES-256-GCM using `CREDENTIAL_ENCRYPTION_KEY`. The key lives
  in the environment, not in the database.
- **OAuth CSRF state and PKCE verifier**: hashed / encrypted, single use,
  10-minute TTL.
- **Runtime proxy tokens**: encrypted, short-lived (about one hour).
- **Executions**: the code string (needed to reattach a running job), its
  SHA-256, status, output and timestamps. Completed and failed rows, including
  their code, are pruned after `AUDIT_RETENTION_DAYS` (default 30) at startup.
- **Audit rows**: tool name, status, duration, correlation ID. No arguments.

## Secrets you must protect

| Secret | Impact if leaked |
| ------ | ---------------- |
| `AUTH_BEARER_TOKENS` | anyone can call your MCP tools and run code on your Colab account |
| `ADMIN_TOKEN` | local admin endpoints (only reachable from loopback) |
| `GOOGLE_CLIENT_SECRET` | together with a stored grant, token theft |
| `CREDENTIAL_ENCRYPTION_KEY` | decrypts the database's Google credentials |
| `GOOGLE_REFRESH_TOKEN` | long-lived access to your Colab account |

Rotate bearer tokens by adding a new value next to the old one
(`AUTH_BEARER_TOKENS=new,old`), restart, move clients over, then remove the old
value. Rotate the encryption key only by re-authorizing Google afterwards.

## Deployment expectations

- Terminate TLS in front of the gateway. `REQUIRE_HTTPS=true` is the default.
- Keep the app bound to `127.0.0.1` behind a reverse proxy, or to a private
  interface on a trusted network.
- Never expose `/admin`: the app only accepts it from loopback and the provided
  nginx/Caddy templates return 404 for it.
- The gateway refuses to silently fall back from GPU to CPU.
- `delete_runtime` is hidden unless `EXPOSE_DELETE_RUNTIME=true`.

## Out of scope

- Google's own service, quotas, account restrictions or Colab terms.
- A compromised host: an attacker with root can read the process environment.
- Clients that leak their bearer token (for example by putting it in a URL).

## Dependencies

Dependencies are pinned in `package-lock.json` and updated through Dependabot.
Please report a vulnerable transitive dependency through the private advisory
link above.
