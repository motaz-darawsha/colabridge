# Deploy on localhost

Use this when the MCP client runs on the same machine as the gateway — a laptop,
a workstation, or a dev container. No domain, no TLS, no reverse proxy.

Resulting URL: `http://127.0.0.1:8787/mcp`

---

## 1. Install and configure

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init
```

`npm run init` defaults to `PUBLIC_BASE_URL=http://127.0.0.1:8787`,
`REQUIRE_HTTPS=false` and `HOST=127.0.0.1`. That is exactly what local mode
needs.

## 2. Authorize Google

A localhost HTTP callback is a valid OAuth redirect for Google, so you can use
either client type.

**Web application client** (callback must be registered as
`http://127.0.0.1:8787/oauth/google/callback` in Google Cloud):

```bash
npm start                          # terminal 1
npm run google:authorize           # terminal 2
```

**Desktop client** (no redirect registration at all):

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
# paste GOOGLE_REFRESH_TOKEN=... into .env
npm start
```

## 3. Start and verify

```bash
npm run healthcheck
npm run smoke
npm run smoke -- --call colab_status --args '{"refresh":true}'
```

## 4. Connect the client

```
URL:    http://127.0.0.1:8787/mcp
Header: Authorization: Bearer <AUTH_BEARER_TOKENS from .env>
```

For clients that only accept a token field, paste the token there.

## Notes

- `REQUIRE_HTTPS=true` would reject this setup. Keep it `false` for loopback.
- The admin endpoints (`/admin/*`) are reachable from loopback only and still
  require `ADMIN_TOKEN`. The helper scripts use it automatically.
- To expose the same instance to your LAN later, see
  [private IP](deploy-private-ip.md); do not change `HOST` to `0.0.0.0` and
  call it a day.
- Data lives in `./var/` (`state.db`, `transfers/`). Delete it to start clean;
  you will need to re-authorize Google.
