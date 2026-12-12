# Troubleshooting

Work from the inside out: process → readiness → local MCP → public MCP →
client. Most problems are one of five things: env, Google grant, TLS, Host
header, or GPU eligibility.

---

## 0. The five commands

```bash
sudo systemctl status colabridge --no-pager
sudo journalctl -u colabridge -n 100 --no-pager -o cat
curl -s http://127.0.0.1:8787/health/ready | jq
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke
curl -sI https://colab.example.com/health/live
```

If the first three are healthy and the fourth fails, the problem is in the
gateway's outbound path. If only the fifth fails, it is DNS/TLS/proxy.

## Service will not start

Read the exit reason in `journalctl`:

| Log line | Cause |
| --- | --- |
| `Missing required environment variable: ADMIN_TOKEN` | Env not loaded or incomplete |
| `CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes` | Key is not base64 of 32 bytes |
| `Invalid boolean value` | e.g. `REQUIRE_HTTPS=yes please` |
| `EADDRINUSE` | Another process owns the port |
| `EACCES` on `state.db` | Wrong ownership or `ProtectSystem` path |

```bash
sudo -u colabridge test -r /etc/colabridge/colabridge.env && echo readable
sudo -u colabridge test -w /var/lib/colabridge && echo writable
sudo ss -ltnp | grep 8787
```

The systemd unit loads `/etc/colabridge/colabridge.env`; a `.env` in
`/opt/colabridge` is ignored by the service.

## 401 Unauthorized

- The client header must be `Authorization: Bearer <token>` — no `Bearer:`,
  no token in the URL.
- Compare with `AUTH_BEARER_TOKENS` exactly; whitespace counts.
- Multiple tokens are comma-separated, each ≥ 32 chars.
- The response must include `WWW-Authenticate: Bearer realm="colabridge"`. If
  it does not, you are hitting nginx or Cloudflare, not the gateway.
- If you rotated tokens, restart after editing the env.

## 403 origin_not_allowed

A browser client sent an `Origin` that is not in `ALLOWED_ORIGINS`. Add the
exact origin (`https://app.example.com`, or `*.example.com`) or leave the list
empty for server-to-server clients, which send no Origin.

## 404 Not Found

- Wrong path: the endpoint is `POST /mcp`, not `/` or `/sse`.
- You are hitting `/admin/*` from outside loopback; that is intentional.
- nginx vhost not enabled, or another default server is answering.

## 421 Misdirected Request

`Host` is not in `ALLOWED_HOSTS`. If you changed `PUBLIC_BASE_URL`, update
`ALLOWED_HOSTS` or leave it empty to derive it. Behind a proxy, make sure nginx
forwards `Host $host` unchanged.

## 502 / 504 / 526 at the proxy

- `502`: origin down. `systemctl status colabridge`.
- `504`: proxy timeout. The `/mcp` location needs `proxy_read_timeout 660s`.
- `526`: Cloudflare could not validate the origin certificate.
- `525`: TLS handshake failed — check the certificate paths in nginx.

## Health is not_ready

`/health/ready` names its reasons:

| Reason | Fix |
| --- | --- |
| `google oauth client is not configured` | Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, restart |
| `google account is not authorized (not_authorized)` | Run `npm run google:authorize` or seed `GOOGLE_REFRESH_TOKEN` |
| `google account is not authorized (reauth_required)` | Revoke the old grant, authorize again |
| `database: …` | Permissions, disk, or corruption; see [recovery](recovery.md) |

## Google authorization problems

| Symptom | Fix |
| --- | --- |
| `redirect_uri_mismatch` | The console URI must match `GOOGLE_REDIRECT_URI` exactly — scheme, host, port, path, no trailing slash |
| `access_denied` | Add the account as a test user, or publish the consent screen |
| `invalid_client` | Wrong secret, or a Desktop client used for a Web flow (or vice versa) |
| `NO_REFRESH_TOKEN` | Revoke the app grant at myaccount.google.com/permissions and authorize again |
| `GOOGLE_REAUTH_REQUIRED` every 7 days | Consent screen in Testing mode; publish it |
| `OAUTH_NOT_CONFIGURED` | Client ID/secret missing in the *service* env file |

If `admin/google/authorize` returns `404`, you are not on loopback or nginx is
proxying `/admin` (it must not).

## GPU problems

### `GPU_UNAVAILABLE`

No eligible GPU right now, and CPU fallback is disabled (correct default).
Options:

- retry later — free-tier GPU availability fluctuates,
- ask for a different accelerator (`T4`, `L4`, `A100`),
- explicitly accept CPU with `COLAB_ALLOW_CPU_FALLBACK=true` and restart.

### `PERMISSION_DENIED` / "The caller does not have permission"

The requested spec is **not eligible** for this account. This happens when a
client asks for a spec it saw in a raw Colab response without checking
`eligible`. The gateway only creates specs with `eligible: true`; if a tool
call still returns this, run `list_runtime_specs` and pick from that list.

Note: Google omits the `eligible` flag entirely for unusable specs. Missing is
not `true`. A regression test covers this exact case.

### The runtime is CPU but I asked for GPU

Check the runtime spec returned by `colab_status`. If `COLAB_REQUIRE_GPU=true`
and no GPU was available, creation should have failed rather than downgraded.
If you set `COLAB_ALLOW_CPU_FALLBACK=true`, CPU is expected.

## Execution problems

### `SESSION_BUSY`

One execution per kernel is allowed. Reattach:

```json
{"execution_id":"<id from the error details or the previous response>"}
```

Do not submit different code to the same session while it is busy.

### `status: running` again and again

The code is longer than `COLAB_EXECUTE_WAIT_SECONDS` (default 50). Keep
calling `colab_reattach_execution`; the code runs once. Increase the wait only
up to your proxy/client idle timeout.

### `RUNTIME_LOST`

The runtime disappeared (Colab reclaimed it, or the account hit a limit).
Results are lost. Re-run only if the code is idempotent; the gateway will not
silently re-run side-effecting code. Use `retry_on_runtime_loss=true`
explicitly if you accept that.

### `EXECUTION_ID_REUSED`

The same UUID was used with different code. IDs are immutable. Generate a new
UUID for new code.

## File transfer problems

| Error | Cause | Fix |
| --- | --- | --- |
| `FILE_EXISTS` | Destination exists | `overwrite: true` |
| `FILE_TOO_LARGE` | Over `MAX_TRANSFER_BYTES` | Split, or raise the limit |
| `FILE_TRANSFER_FAILED` | Proxy rejected the request | Check runtime is ready; retry |
| `NO_CONNECTION_INFO` | Runtime has no proxy URL/token | `get_runtime`, then retry |
| Path rejected | Absolute path, `..`, or prefix not allowed | Use a relative path under `content/` |

A `.part` file means the download did not finish. Retrying resumes from its
size; delete it to start over. Uploads are chunked; a failure leaves a partial
remote file, so re-upload with the same name.

## Rate limits

`429` with `Retry-After`. Limits are per token:
`RATE_LIMIT_PER_MINUTE` (default 120) and
`EXECUTE_RATE_LIMIT_PER_MINUTE` (default 20). Raise them if a legitimate agent
loop hits them, or slow the loop down.

## Client-specific

**Mistral**: remove and re-add the connector after changing the tool list; it
caches `tools/list`. Use the token field, not an OAuth prompt.

**Claude Desktop**: `claude_desktop_config.json` is for stdio servers. Use a
remote connector UI or a bridge for HTTP.

**Cursor / VS Code**: some versions require `"type": "http"` and an explicit
`Accept: application/json, text/event-stream`. The config examples in
[client setup](mistral-connector.md) include both.

**SSE parsing**: if your client only accepts `application/json`, send
`Accept: application/json, text/event-stream` and handle `data:` lines. The
smoke script is a working reference.

## Still stuck

Collect, with secrets redacted:

```bash
journalctl -u colabridge --since '30 min ago' -o cat
curl -s http://127.0.0.1:8787/health/ready | jq
sudo nginx -t
```

Every log line has a correlation ID; the `X-Request-Id` response header
matches it. Include it in a bug report. Never paste bearer tokens, client
secrets, refresh tokens or full env files.
