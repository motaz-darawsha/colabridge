# Configuration reference

All configuration is environment variables, validated at boot by
`src/config.js`. The process exits with a clear message on invalid values.

Env file lookup order:

1. `ENV_FILE` if set (error if missing),
2. `./.env`,
3. `/etc/colabridge/colabridge.env`,
4. `/etc/colab-mcp/colab-mcp.env` (legacy path).

`npm run init` generates a complete file with random secrets. `.env.example`
documents every variable; this page explains the choices.

---

## HTTP server

| Variable | Default | Notes |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Use `0.0.0.0` only for Docker or a trusted private network |
| `PORT` | `8787` | 1–65535 |
| `MCP_PATH` | `/mcp` | Must start with `/` |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:PORT` | The URL clients use; no trailing slash. Drives the OAuth redirect and landing page |
| `TRUST_PROXY` | `true` | Honour `X-Forwarded-*` from a reverse proxy |
| `REQUIRE_HTTPS` | `true` | Reject plain HTTP unless the request is loopback |
| `ALLOWED_HOSTS` | derived | Empty means `PUBLIC_BASE_URL` host + `localhost`, `127.0.0.1`, `[::1]` |
| `ALLOWED_ORIGINS` | empty | Browser origins allowed to call `/mcp`. Server-to-server clients send no `Origin` |
| `MAX_REQUEST_BODY` | `4mb` | MCP JSON only; file bytes never pass through this limit |
| `LOG_LEVEL` | `info` | `trace`, `debug`, `info`, `warn`, `error`, `silent` |

`REQUIRE_HTTPS=false` is the switch for private-IP and plain-HTTP installs. It
does not weaken bearer auth or the loopback rule for `/admin`.

## Inbound authentication

| Variable | Required | Notes |
| --- | --- | --- |
| `AUTH_BEARER_TOKENS` | yes | Comma-separated, each ≥ 32 chars; a shorter value fails startup. Multiple values allow rotation without downtime |
| `MISTRAL_BEARER_TOKENS` / `MISTRAL_BEARER_TOKEN` | legacy | Accepted when `AUTH_BEARER_TOKENS` is empty |
| `ADMIN_TOKEN` | yes | ≥ 32 chars, separate from client tokens |

If no client token is configured the server still starts but every `/mcp` call
returns 401. `npm run init` always writes one.

Generate values:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

## Google OAuth

| Variable | Default | Notes |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | — | From Google Cloud |
| `GOOGLE_CLIENT_SECRET` | — | From Google Cloud |
| `GOOGLE_REDIRECT_URI` | `${PUBLIC_BASE_URL}/oauth/google/callback` | Must match the console exactly |
| `GOOGLE_SCOPES` | `.../auth/colaboratory` | The Colab scope is required; do not add unrelated scopes |
| `GOOGLE_REFRESH_TOKEN` | — | Optional import for hosts without a public callback. Encrypted into SQLite on first start |

`GOOGLE_REFRESH_TOKEN` is only read when the database has no grant yet. Once
imported, remove it from the environment if you prefer; the stored copy is
enough.

## Storage

| Variable | Default | Notes |
| --- | --- | --- |
| `DB_PATH` | `./var/state.db` | SQLite (WAL). Must be writable |
| `CREDENTIAL_ENCRYPTION_KEY` | required | Base64 of exactly 32 bytes |
| `TRANSFER_ROOT` | `./var/transfers` | Local root for uploads/downloads |
| `COLAB_ALLOWED_REMOTE_PREFIXES` | `content` | Remote paths must start with one of these |
| `MAX_TRANSFER_BYTES` | `2147483648` (2 GB) | Per file |
| `UPLOAD_CHUNK_BYTES` | `33554432` (32 MB) | 1 KiB–49 MB |

Generate the key:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

> [!WARNING]
> Changing `CREDENTIAL_ENCRYPTION_KEY` makes the stored Google grant
> unreadable. The gateway reports `Stored Google credentials are unreadable`
> and you must authorize Google again. There is no recovery path by design.

## Upstream

| Variable | Default | Notes |
| --- | --- | --- |
| `COLAB_MCP_URL` | `https://colaboratory.googleapis.com/mcp` | Do not point at anything else unless you are testing |
| `UPSTREAM_TIMEOUT_MS` | `30000` | Per JSON-RPC request |
| `UPSTREAM_MAX_CONCURRENCY` | `8` | Local semaphore, 1–64 |
| `UPSTREAM_RETRY_ATTEMPTS` | `3` | 1–8 |
| `COLAB_EXECUTE_WAIT_SECONDS` | `50` | 0–590; 0 means 600. Keep below proxy idle timeouts |
| `COLAB_CREATE_WAIT_SECONDS` | `120` | 5–590 |

## Runtime policy

| Variable | Default | Notes |
| --- | --- | --- |
| `COLAB_REQUIRE_GPU` | `true` | Refuse to run without an accelerator |
| `COLAB_ALLOW_CPU_FALLBACK` | `false` | Set true only if you accept CPU |
| `COLAB_GPU_PREFERENCE` | `T4,L4,A100,G4,P100,V100` | Ordered |
| `COLAB_VARIANT` | empty | Optional variant override; empty derives it from `COLAB_REQUIRE_GPU` |
| `COLAB_SHAPE` | `SHAPE_STANDARD` | Default shape preference; per-call `shape` wins |
| `EXPOSE_DELETE_RUNTIME` | `false` | Adds `delete_runtime` to the tool list |

The GPU preference is a preference, not a guarantee. Colab decides what your
account can actually get; the gateway only picks from specs the upstream marks
`eligible`.

## Limits

| Variable | Default | Notes |
| --- | --- | --- |
| `RATE_LIMIT_PER_MINUTE` | `120` | Per token |
| `EXECUTE_RATE_LIMIT_PER_MINUTE` | `20` | Execution and create tools |
| `MAX_CODE_BYTES` | `1048576` | 1 MB |
| `AUDIT_RETENTION_DAYS` | `30` | Audit rows and completed execution rows (including code) are pruned after this |

## Test-only

| Variable | Default | Notes |
| --- | --- | --- |
| `ALLOW_INSECURE_LOCAL_PROXY` | `false` | Lets the file proxy use plain HTTP on loopback. The mock server needs it; production must not |

## Minimal working sets

**Localhost**

```dotenv
PUBLIC_BASE_URL=http://127.0.0.1:8787
HOST=127.0.0.1
REQUIRE_HTTPS=false
AUTH_BEARER_TOKENS=<48 bytes>
ADMIN_TOKEN=<48 bytes>
CREDENTIAL_ENCRYPTION_KEY=<32 bytes base64>
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
```

**Production domain**

```dotenv
PUBLIC_BASE_URL=https://colab.example.com
HOST=127.0.0.1
TRUST_PROXY=true
REQUIRE_HTTPS=true
AUTH_BEARER_TOKENS=<48 bytes>
ADMIN_TOKEN=<48 bytes>
CREDENTIAL_ENCRYPTION_KEY=<32 bytes base64>
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://colab.example.com/oauth/google/callback
```

Validate without starting the server:

```bash
node -e "import('./src/config.js').then(m => console.log(JSON.stringify(m.loadConfig(), null, 2)))"
```
