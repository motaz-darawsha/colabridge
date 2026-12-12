# Test report

Date: 2026-12-12 (UTC)
Version: 1.0.0

This report separates three things: what the automated suite proves, what was
verified live against Google, and what remains unverified. The live checks were
run on a single-node Ubuntu 26.04 deployment (nginx 1.28.3, Node 26.13.1)
behind Cloudflare, with the service bound to loopback.

## 1. Automated suite — PASS

```bash
npm test
```

Result: **39 tests, 39 passed, 0 failed** (≈15 s).

The suite runs against an in-process mock of the Colab MCP server and the
runtime file proxy, including base64 chunked `PUT`, raw `GET` with `Range`, and
proxy-token rejection.

| Area | Tests | Result |
| --- | --- | --- |
| Bearer auth, 401 challenge, protocol version | 3 | pass |
| Static tool list, 15 tools, `delete_runtime` hidden/opt-in | 2 | pass |
| `colab_status` subscription/specs/policy | 1 | pass |
| GPU reuse, single create, no silent CPU fallback | 2 | pass |
| Ineligible spec exclusion (`eligible` must be `true`) | covered by GPU test | pass |
| Persistent kernel state, long-running reattach, no double run | 2 | pass |
| Per-kernel concurrency lock (`SESSION_BUSY`) | 1 | pass |
| Runtime loss: no auto-rerun, explicit recovery | 1 | pass |
| SSE upstream parsing | 1 | pass |
| Health, rate limit, Origin, body-size limits | 4 | pass |
| OAuth PKCE/state, encrypted storage, single-flight refresh, `invalid_grant`, missing refresh token, re-consent, revoke, unconfigured | 8 | pass |
| `GOOGLE_REFRESH_TOKEN` import, neutral env names, host derivation | 2 | pass |
| Upload small/chunked, path traversal, download + checksum verification, overwrite, Range resume, proxy-token refresh, legacy AAD, size cap | 7 | pass |
| Restart reuses runtime/session, running execution survives restart, create requestId resume, missing runtime detection | 4 | pass |
| Low-level tool flow: create/get/list runtime, session, execute, delete | 1 | pass |

Notable assertions:

- after a restart, `colab_execute` returns `COUNT=2` on the same kernel and no
  second runtime is created;
- a running execution is reattached after restart with `executeRuns` still 1;
- a timed-out create reuses the same `requestId` and produces one runtime;
- raw SQLite bytes do not contain the access or refresh token;
- concurrent `getAccessToken` calls trigger exactly one refresh;
- path traversal in either direction returns `INVALID_ARGUMENT`;
- a stale runtime proxy token is refreshed and the transfer retried;
- an ineligible `T4/SHAPE_HIGHMEM` decoy is never selected.

## 2. Deployment checks — PASS

```text
systemctl is-active colabridge      → active
systemctl is-enabled colabridge     → enabled
ss -ltnp | grep 8787                → 127.0.0.1:8787 (loopback only)

nginx -t                            → syntax ok
HTTP → HTTPS redirect               → 301
GET /health/live                    → 200 {"status":"ok",...}
GET /health/ready                   → 503 until OAuth is configured
```

Public HTTPS:

```text
GET  /health/live                   → HTTP/2 200
POST /mcp without bearer            → HTTP/2 401
                                      www-authenticate: Bearer realm="colabridge"
POST /mcp initialize with bearer    → 200, SSE event: message
                                      protocolVersion 2025-06-18
                                      serverInfo.name colabridge
POST /mcp tools/list                → 15 tools
GET  /admin/status                  → 404 (not publicly reachable)
```

Admin on loopback:

```text
GET  /admin/status with ADMIN_TOKEN     → 200
GET  /admin/status without token        → 401
POST /admin/google/authorize (no creds) → 503 OAUTH_NOT_CONFIGURED
```

Public responses carry `x-content-type-options: nosniff`,
`referrer-policy: no-referrer`, `x-frame-options: DENY`,
`permissions-policy: camera=(), microphone=(), geolocation=()` and HSTS on the
TLS vhost.

## 3. Live Google checks — PASS

| Item | Result |
| --- | --- |
| OAuth authorization + PKCE callback | **pass** — callback stored the token |
| Encrypted token row | **pass** — scope `colaboratory`, status `active` |
| `/health/ready` | **pass** — `{"status":"ready","oauth":{"authorized":true}}` |
| `get_subscription` | **pass** — `SUBSCRIPTION_TIER_FREE` |
| `list_runtime_specs` | **pass** — CPU/GPU/TPU specs, T4/L4/A100/G4 eligible, others not |
| `list_runtimes` | **pass** |
| `create_runtime` (T4 standard) | **pass** |
| Real Python on GPU | **pass** — Tesla T4, `torch.cuda.is_available() == True`, torch 2.14.1+cu130, Python 3.13.18 |
| Persistent kernel state | **pass** — `COUNT` went 1 → 2 on the same session |
| Runtime/session reuse after `systemctl restart` | **pass** — same runtime, `COUNT` 2 → 3 |
| Google access-token refresh | **pass** — forced refresh moved expiry, upstream 200 |
| Upload through the real runtime proxy | **pass** — 19 bytes, 1 chunk, readable as `/content/diag-input.csv` |
| Download through the real runtime proxy | **pass** — SHA-256 matched local bytes |
| Public HTTPS `colab_execute` through Cloudflare | **pass** — completed in one call |
| Mistral connector | **pass** — tool list and calls reached the gateway |

### Root cause of "The caller does not have permission"

An early live run failed with `UPSTREAM_ERROR: The caller does not have
permission`. It was a real gateway bug:

- `list_runtime_specs` marks usable specs with `"eligible": true` and **omits**
  the field for specs the account cannot use (for example
  `T4/SHAPE_HIGHMEM`).
- `normalizeSpec` treated a missing flag as eligible, so `chooseSpec` selected
  `VARIANT_GPU/T4/SHAPE_HIGHMEM` — the first entry in the T4 tier — and Google
  rejected it.
- The database confirmed it: both failed `create_requests` rows were
  `{"accelerator":"T4","shape":"SHAPE_HIGHMEM"}`.
- A direct call with `T4/SHAPE_STANDARD` succeeded.

Fix: a spec is eligible only when `eligible === true`; the mock gained an
ineligible T4 HIGHMEM decoy, the GPU test asserts the created spec is
`SHAPE_STANDARD`, and the upstream error maps to `PERMISSION_DENIED` instead of
`UPSTREAM_ERROR`. After the fix, `colab_status` reports `eligible: true` only
for CPU standard, T4 standard and TPU V5E1 on the test account.

## 4. Isolation

- Only a new nginx vhost was added; existing vhosts were untouched.
- The service runs as an unprivileged user with `ProtectSystem=strict`,
  `ProtectHome=true`, an empty capability set and
  `ReadWritePaths=/var/lib/colabridge`.
- The app binds `127.0.0.1:8787`.
- Secrets live in `/etc/colabridge/colabridge.env`, mode 0640, root-owned.
- No Colab runtime was created or deleted during deployment. The verification
  runtime was left running intentionally so the connector could reuse it.

## 5. Still unverified

| Item | Why |
| --- | --- |
| Docker Compose on this environment | Docker is not installed on the test host; the image build and container start run in CI |
| Cloudflare behavior for a >100 s execution | needs a long job; the `status=running` + reattach path is unit-tested |
| 7-day refresh-token expiry in Testing mode | time-based; publish the OAuth app to Production |
| Second Google account / multi-tenant | out of scope: one grant per instance |

## 6. Residual risks

1. A Testing-mode OAuth app expires refresh tokens after 7 days.
2. A hard 100 s proxy limit would require reattach; that path exists but the
   exact timeout of every client/proxy combination is not tested.
3. `delete_runtime` is disabled; freeing quota must be deliberate.
4. SQLite backups are useless without the matching encryption key.
5. Clients that cache `tools/list` need the connector re-added after a tool-set
   change.
