# Architecture

## Topology

```
MCP client (Mistral, Claude, Cursor, VS Code, …)
        │  HTTPS + Authorization: Bearer <static token>
        ▼
TLS terminator (nginx, Caddy, Cloudflare Tunnel, or the app itself on a
trusted LAN)
  /mcp                → 127.0.0.1:8787   (SSE-friendly, 660s read timeout)
  /oauth/google/*     → 127.0.0.1:8787   (callback + landing page)
  /health/*           → 127.0.0.1:8787
  /admin/*            → 404 (loopback only, never proxied)
        ▼
colabridge (systemd or container, unprivileged user, Node 24+)
  ├── HTTP server (Express 5) + MCP SDK Streamable HTTP transport
  ├── static MCP tools (15 by default)
  ├── Google OAuth + encrypted token store
  ├── Colab MCP JSON-RPC client
  ├── runtime / session / execution manager
  ├── file transfer client
  └── SQLite (WAL)
        │  HTTPS + Google access token
        ▼
https://colaboratory.googleapis.com/mcp   (stateless, protocol 2025-06-18)
        │  connectionInfo.url + X-Colab-Runtime-Proxy-Token
        ▼
Colab runtime proxy (file transfer)
```

## Why this shape

- The upstream is the hosted **stateless** Colab MCP server. There is no
  upstream session to keep; every JSON-RPC POST is independent.
- The gateway is stateless per HTTP request: a fresh `McpServer` and transport
  are created per request, so a retried request needs no in-memory state.
- All continuity is in SQLite: runtime IDs, sessions, executions, create
  requests, leases and OAuth tokens. A restart loses nothing.
- TLS is terminated in front so the app can stay on loopback and never manage
  certificates. nginx, Caddy, Cloudflare Tunnel and a private IP are all
  supported without code changes.
- The tool list is static because several clients cache `tools/list` and some
  do not support dynamic discovery.

## Request flow (tool call)

1. The proxy forwards `POST /mcp` with `X-Forwarded-Proto`.
2. Express applies a correlation ID, security headers, Host/HTTPS/Origin checks.
3. The bearer token is compared in constant time against every configured
   token.
4. A per-token rate limit is applied (stricter for execution tools).
5. The JSON body is size-limited and parsed.
6. A new MCP server with the static tool set is connected to a new Streamable
   HTTP transport.
7. The handler calls the manager, which reads/writes SQLite and calls the
   upstream with a Google access token.
8. Responses stream back as SSE (`event: message`). Keepalives stop proxies
   from closing long waits.
9. Tool, status, duration and correlation ID are written to the audit table and
   journald. Secrets are redacted.

## Google OAuth

- Web or Desktop client, depending on whether a public HTTPS callback exists.
- Authorization URL: `access_type=offline`, `prompt=consent`,
  `include_granted_scopes=true`, PKCE `S256`, random `state`.
- `state` is stored as a SHA-256 hash; the PKCE verifier is encrypted with
  AES-256-GCM bound to that hash, with a 10-minute TTL and single use.
- Token exchange stores access token, refresh token, scope and expiry encrypted
  in `oauth_tokens`. AAD binds the ciphertext to the token-store purpose.
- Access tokens refresh 2 minutes before expiry with a single in-flight promise
  to avoid stampedes. `invalid_grant` marks `reauth_required` and produces
  `GOOGLE_REAUTH_REQUIRED`.
- One forced refresh retry happens if the upstream rejects a token with 401.
- `GOOGLE_REFRESH_TOKEN` is imported once at boot when the database has no
  grant, which is how private-IP and NAT installs work.

## Runtime selection

1. `list_runtimes` is always called first.
2. Persisted runtimes Colab no longer lists are marked `missing`; their
   sessions are closed locally. They are never deleted remotely.
3. An existing runtime is reused when it matches the requested accelerator (or
   is a GPU when GPU is required). Among equals, least-recently-used wins.
4. If none matches, `list_runtime_specs` picks the first **eligible** spec in
   preference order.
5. CPU is used only when `COLAB_REQUIRE_GPU=false` or
   `COLAB_ALLOW_CPU_FALLBACK=true`. Otherwise the call fails with
   `GPU_UNAVAILABLE`.
6. Creation uses a persisted UUID `requestId`, so a retry resumes the same
   request instead of allocating a second runtime.
7. The gateway never calls `delete_runtime` unless the tool is explicitly
   exposed and the caller asks.

## Sessions and executions

- Sessions are named deterministically from runtime + purpose, so creating the
  same purpose twice is idempotent. Before reuse, upstream `list_sessions`
  confirms the session still exists.
- Each execution gets a UUID v4 `executionId` and a row with the code and its
  SHA-256. Completed/failed rows are pruned with the audit retention window.
- A lease row (`session:<name>`) enforces one execution per kernel. A second
  concurrent call gets `SESSION_BUSY` with the active execution ID.
- A call waits at most `COLAB_EXECUTE_WAIT_SECONDS` (default 50, max 590),
  below typical proxy timeouts. If the code is still running, the tool returns
  `status=running` plus `reattach_with`.
- `colab_reattach_execution` repeats the identical upstream call with the same
  session and execution ID. Once a result is stored, reattach returns it from
  SQLite and makes no upstream call.
- If the runtime is gone, the execution is marked failed and the gateway
  returns `RUNTIME_LOST`. Automatic re-run happens only with
  `retry_on_runtime_loss=true`, because code may have side effects.
- Leases expire; a crash cannot lock a kernel forever. Startup prunes expired
  leases and logs recoverable executions and pending creates.

## File transfer

- Download: `GET {connectionInfo.url}/files/{path}`, raw bytes, `Range`
  supported. Writes to `<destination>.part`, resumes from its size, caps total
  size, computes SHA-256 (and compares an optional expected digest), then
  renames.
- Upload: `PUT {connectionInfo.url}/api/contents/{path}` with
  `{type:"file",format:"base64",content}`; chunks are numbered `1..N` with
  `-1` on the last chunk; a single-chunk file omits `chunk`. Parent directories
  are created one level per request.
- Each request stays below 50 MB (default chunk 32 MB, max 49 MB).
- The proxy token is cached encrypted until 5 minutes before expiry. A 401/404
  triggers one forced `get_runtime` refresh and a retry.
- Local paths resolve under `TRANSFER_ROOT` with realpath checks; remote paths
  must be relative, contain no `.`/`..`, and start with
  `COLAB_ALLOWED_REMOTE_PREFIXES` (default `content`).

## SQLite schema

| Table | Purpose |
| --- | --- |
| `meta` | schema/version and startup markers |
| `oauth_tokens` | encrypted Google credentials (single row) |
| `oauth_states` | hashed CSRF state + encrypted PKCE verifier, TTL, single use |
| `runtimes` | known runtimes, spec, status, last use |
| `runtime_connection` | encrypted runtime proxy URL + token + expiry |
| `sessions` | runtime sessions and purpose |
| `executions` | code, code hash, status, result, attempts, timestamps |
| `create_requests` | idempotent runtime creation request IDs |
| `leases` | per-kernel concurrency locks with TTL |
| `audit` | tool, status, duration, correlation ID |

WAL mode, `synchronous=NORMAL`, `busy_timeout=5000`, foreign keys on.

## Error taxonomy

Upstream failures are classified from HTTP status, headers and tool text:

`RESOURCE_EXHAUSTED`, `DEADLINE_EXCEEDED`, `FAILED_PRECONDITION`,
`NOT_FOUND`, `UNAVAILABLE`, `PERMISSION_DENIED`, `UNAUTHENTICATED`,
`INVALID_ARGUMENT`, `UPSTREAM_ERROR`.

Policy/gateway errors: `UNAUTHORIZED`, `GOOGLE_REAUTH_REQUIRED`,
`GOOGLE_REFRESH_FAILED`, `OAUTH_NOT_CONFIGURED`, `GPU_UNAVAILABLE`,
`NO_RUNTIME`, `RUNTIME_LOST`, `SESSION_BUSY`, `EXECUTION_ID_REUSED`,
`FILE_TOO_LARGE`, `FILE_EXISTS`, `FILE_TRANSFER_FAILED`, `NO_CONNECTION_INFO`.

MCP tool failures return `isError: true` with a JSON payload in
`structuredContent`; transport/auth failures use HTTP status codes and
JSON-RPC error objects.

## Limits and timeouts

| Setting | Default | Notes |
| --- | --- | --- |
| `COLAB_EXECUTE_WAIT_SECONDS` | 50 | keep below proxy/client timeouts |
| `COLAB_CREATE_WAIT_SECONDS` | 120 | resumable |
| `UPSTREAM_TIMEOUT_MS` | 30000 | per JSON-RPC request |
| `UPSTREAM_MAX_CONCURRENCY` | 8 | local semaphore |
| `MAX_REQUEST_BODY` | 4 MB | MCP JSON only; files do not pass here |
| `MAX_TRANSFER_BYTES` | 2 GB | per upload/download |
| `UPLOAD_CHUNK_BYTES` | 32 MB | max 49 MB |
| `RATE_LIMIT_PER_MINUTE` | 120 | per bearer token |
| `EXECUTE_RATE_LIMIT_PER_MINUTE` | 20 | execution/create tools |
| `MAX_CODE_BYTES` | 1 MB | code size |
| `AUDIT_RETENTION_DAYS` | 30 | audit pruning |

## No keep-alive tricks

The gateway does not fake activity or work around Colab quotas. Resumability
uses the documented `executionId` semantics and the documented runtime
lifecycle. Sessions are closed only when the caller asks.

## Known constraints

- The upstream is stateless; only Colab runtime sessions carry kernel state.
- A hard proxy timeout under the local wait still requires reattach; that path
  is built in.
- Clients with a cached static tool list need the connector re-added after a
  tool-set change.
- Google "Testing" consent mode expires refresh tokens after 7 days.
- One instance holds one Google grant. Multiple accounts mean multiple
  instances.
