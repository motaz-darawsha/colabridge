# CLI and scripts

All scripts are plain Node.js, read the same env file as the server, and exit
non-zero on failure. Run them with `npm run <name>` from the repo.

| Command | What it does |
| --- | --- |
| `npm run init` | Creates `.env` with random secrets |
| `npm start` | Starts the gateway in the foreground |
| `npm run dev` | Same with `--watch` |
| `npm test` | 38 integration tests against the mock upstream |
| `npm run healthcheck` | Calls `/health/ready`, exits non-zero if not ready |
| `npm run smoke` | MCP client: initialize and list tools; `--call` invokes a tool |
| `npm run google:authorize` | Browser authorization through the loopback admin endpoint |
| `npm run google:token` | Desktop-client loopback flow; prints `GOOGLE_REFRESH_TOKEN` |

---

## `npm run init`

```bash
npm run init
npm run init -- --url https://colab.example.com
npm run init -- --force
ENV_FILE=/etc/colabridge/colabridge.env npm run init
```

Generates a 48-byte bearer token, a 48-byte admin token and a 32-byte
AES-256-GCM key. Writes mode 600. Refuses to overwrite without `--force`.
`--url` also sets `ALLOWED_HOSTS` and `REQUIRE_HTTPS`.

It prints the MCP URL and the bearer token exactly once. If you lose the token,
read it from the env file or rotate it.

## `npm run healthcheck`

```bash
npm run healthcheck
ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
```

Prints the full readiness JSON. `0` = ready, `1` = not ready or unreachable.
Never prints secrets.

## `npm run smoke`

```bash
npm run smoke
npm run smoke -- --url https://colab.example.com/mcp
npm run smoke -- --token <bearer>
npm run smoke -- --call colab_status --args '{"refresh":true}'
npm run smoke -- --call colab_ensure_runtime --args '{"require_gpu":true}'
npm run smoke -- --call colab_execute --args '{"code":"print(1+1)"}'
```

Without `--call`, it initializes and lists tools. With `--call`, it invokes that
tool with `--args`. It sends
`Authorization: Bearer` and accepts both JSON and SSE responses. Useful as a
post-deploy check and as a minimal reference client.

## `npm run google:authorize`

```bash
npm run google:authorize
ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize
```

Waits up to 15 s for the local server, calls
`POST /admin/google/authorize` with `ADMIN_TOKEN` and prints the URL. The helper
exits; the gateway completes the callback when you approve in the browser, so it
must be reachable at the redirect URI.

For a host without a public callback, use `google:token` instead.

## `npm run google:token`

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
npm run google:token -- --port 9000 --no-open
```

Run on a machine with a browser, using a **Desktop** OAuth client. Listens on
`127.0.0.1:8765`, uses PKCE, prints the authorization URL, and on approval
prints:

```
GOOGLE_REFRESH_TOKEN=1//0...
```

Put that value in the server env and restart. The gateway imports it into the
encrypted store on first start and refreshes it forever after.

Options: `--port`, `--client-id`, `--client-secret`, `--no-open`.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success / ready |
| `1` | Failure: config invalid, not ready, authorization failed, HTTP error |

The scripts are safe to use in systemd `ExecStartPost`, CI jobs and cron
monitoring.
