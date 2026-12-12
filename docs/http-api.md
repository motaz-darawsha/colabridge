# HTTP API

Everything is served by one Express app on `HOST:PORT`. Only `/mcp` is meant
for the public internet.

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/mcp` | Bearer | MCP JSON-RPC (Streamable HTTP) |
| `GET` | `/mcp` | — | `405 Method Not Allowed` with an explanatory body |
| `GET` | `/health/live` | — | Process liveness, always 200 while running |
| `GET` | `/health/ready` | — | 200 ready / 503 not ready |
| `GET` | `/oauth/google/callback` | — | Google redirect target |
| `GET` | `/oauth/google/done` | — | Human landing page after consent |
| `POST` | `/admin/google/authorize` | Admin + loopback | Returns an authorization URL |
| `GET` | `/admin/google/status` | Admin + loopback | OAuth status |
| `POST` | `/admin/google/revoke` | Admin + loopback | Revoke and delete the stored grant |
| `GET` | `/admin/status` | Admin + loopback | Counts, leases, pending creates |
| `GET` | `/admin/sessions` | Admin + loopback | Active sessions |
| `GET` | `/admin/executions/:id` | Admin + loopback | One execution row |

`/admin/*` is refused with `404` for any non-loopback peer. Put it behind nginx
and it is unreachable from outside even with the admin token.

---

## MCP endpoint

```
POST /mcp
Authorization: Bearer <AUTH_BEARER_TOKENS>
Content-Type: application/json
Accept: application/json, text/event-stream
```

Supported JSON-RPC methods: `initialize`, `tools/list`, `tools/call`, `ping`,
and notifications (`notifications/initialized`). Protocol version is
`2025-06-18`.

Success is either `application/json` or an SSE stream (`event: message` with
`data:` JSON). Long tool calls emit SSE keepalives. The response to a
`tools/call` is an MCP result:

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [{ "type": "text", "text": "{...}" }],
    "structuredContent": { "status": "finished" },
    "isError": false
  }
}
```

### Failure modes

| Status | Body | Cause |
| --- | --- | --- |
| `400` | JSON-RPC `-32600` | Not a JSON object |
| `401` | JSON-RPC `-32001`, `WWW-Authenticate: Bearer realm="colabridge"` | Missing/wrong bearer |
| `403` | `{"error":"origin_not_allowed"}` | Browser `Origin` not in `ALLOWED_ORIGINS` |
| `404` | text | Wrong path |
| `421` | text | `Host` not in `ALLOWED_HOSTS` |
| `413` | JSON | Body over `MAX_REQUEST_BODY` |
| `429` | `{"error":"rate_limited","retry_after_ms":…}` + `Retry-After` | Rate limit |
| `500` | JSON-RPC error | Unexpected failure; check logs by correlation ID |

Every response carries `X-Request-Id`. Tool-level failures are HTTP 200 with
`isError: true`; that is MCP, not a transport error.

## Health

`GET /health/live`

```json
{ "status": "ok", "uptime_s": 4211, "pid": 812 }
```

`GET /health/ready`

```json
{
  "status": "ready",
  "oauth": { "configured": true, "authorized": true, "status": "active" },
  "upstream": { "last_success_at": "2026-12-12T13:01:02.000Z", "last_error": null },
  "reasons": [],
  "checked_at": "2026-12-12T13:02:00.000Z"
}
```

`503` means not ready, with human-readable `reasons` such as
`google oauth client is not configured` or
`google account is not authorized (not_authorized)`. Point your orchestrator at
this, not at `/health/live`.

## Admin

Requires `Authorization: Bearer <ADMIN_TOKEN>` **and** a loopback peer. The
helper scripts do both automatically.

```bash
# Authorize
curl -s -X POST http://127.0.0.1:8787/admin/google/authorize \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq -r .url

# Status
curl -s http://127.0.0.1:8787/admin/google/status \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq

# Revoke
curl -s -X POST http://127.0.0.1:8787/admin/google/revoke \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq

# Counts
curl -s http://127.0.0.1:8787/admin/status \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq
```

## Reverse-proxy requirements

If TLS terminates upstream:

- forward `Host` unchanged,
- set `X-Forwarded-Proto: https`,
- disable response buffering for SSE,
- allow at least 660 s for `/mcp`,
- do not proxy `/admin/*`.

The shipped nginx and Caddy templates do all of this.
