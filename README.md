<div align="center">

<img src="assets/logo.svg" width="88" alt="Colabridge logo">

# Colabridge

**A self-hosted MCP gateway for Google Colab.**

One stable HTTPS endpoint. Real GPUs. Persistent kernels. Google OAuth handled
for you. Works with Mistral, Claude, Cursor, VS Code, or any MCP client.

[![CI](https://github.com/motaz-darawsha/colabridge/actions/workflows/ci.yml/badge.svg)](https://github.com/motaz-darawsha/colabridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick start](#quick-start) · [Deployment](#choose-your-deployment) · [Tools](#the-mcp-surface) · [Docs](#documentation) · [العربية](docs/ar/README.md)

</div>

---

Google ships a hosted Colab MCP server at
`https://colaboratory.googleapis.com/mcp`, but it expects a Google OAuth access
token on every request, has no persistent runtime story, and cannot be pasted
into clients that only speak "static bearer token". Colabridge sits in front of
it and fixes exactly that:

```
MCP client ──Bearer──▶ Colabridge ──Google OAuth──▶ colaboratory.googleapis.com/mcp
                          │
                          └── SQLite: encrypted refresh token, runtimes,
                              sessions, executions, file transfer state
```

It is a single Node.js process, one SQLite file and one environment file. No
build step, no external database, no queue, no Docker requirement (although
Docker is supported).

## Why this instead of a thin proxy

| Problem with a naive proxy | What Colabridge does |
| --- | --- |
| Every client needs a fresh Google token | You authorize Google once; access tokens are refreshed automatically and stored AES-256-GCM encrypted |
| A new runtime for every call wastes GPU quota | Reuses the newest eligible runtime before creating one, and only creates what the account can actually get |
| Google silently downgrades you to CPU | Refuses CPU fallback by default and picks from an ordered GPU preference list |
| Long Python jobs die at the proxy timeout | Returns a resumable `executionId`; `colab_reattach_execution` waits again |
| A restart loses everything | Runtimes, sessions, executions and their state live in SQLite and recover on boot |
| Clients that lack dynamic tool discovery break | Exposes a fixed, versioned 15-tool surface |
| File transfer is hand-rolled and corrupts | Uses the official runtime proxy with chunking, Range resume, and optional SHA-256 verification against an expected digest |

Verified against real Google, not just a mock: a Tesla T4 runtime was created,
`torch.cuda.is_available()` returned `True`, kernel state survived a service
restart, an access token was refreshed, and an upload/download round-trip
matched hashes. Details in [docs/test-report.md](docs/test-report.md).

## Requirements

- **Node.js 24+** (uses the built-in `node:sqlite`)
- A Google account with Colab access
- One Google Cloud project where you can enable the Colab API (free)
- For the public-domain path: a domain and a TLS certificate (Let's Encrypt is
  fine)

## Quick start

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init            # generates .env with random secrets, prints your token
```

Then authorize Google once. If you have a public HTTPS URL, use the browser
callback flow (`docs/google-cloud-setup.md`). If you do not — private IP, home
lab, NAT, air-gapped box — use the loopback helper and paste one value:

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
# prints GOOGLE_REFRESH_TOKEN=... -> add it to .env
```

Finally:

```bash
npm start               # http://127.0.0.1:8787
npm run smoke           # end-to-end check against the gateway
```

Add `http://127.0.0.1:8787/mcp` to your MCP client with
`Authorization: Bearer <token from npm run init>`, then ask it to call
`colab_status`. That is the whole loop.

> [!IMPORTANT]
> In Google Cloud, an OAuth consent screen left in **Testing** mode expires
> refresh tokens after **7 days**. Publish the app (or use an Internal
> Workspace app) before relying on unattended use.

## Choose your deployment

Four supported shapes, each with a copy-paste guide. The app is identical; only
the URL, TLS and Host settings change.

| Shape | Public URL | Guide |
| --- | --- | --- |
| Domain behind nginx or Caddy | `https://colab.example.com/mcp` | [Domain deployment](docs/deploy-domain.md) |
| Public IP, no DNS | `https://203.0.113.10/mcp` | [Public IP deployment](docs/deploy-public-ip.md) |
| Private IP / LAN / VPN | `http://192.168.1.20:8787/mcp` | [Private IP deployment](docs/deploy-private-ip.md) |
| Localhost only | `http://127.0.0.1:8787/mcp` | [Local deployment](docs/deploy-local.md) |
| No open ports at all | `https://colab.example.com/mcp` | [Cloudflare Tunnel](docs/deploy-cloudflare-tunnel.md) |

Docker users: `docker compose up -d --build` after `npm run init` (see
[docs/deploy-docker.md](docs/deploy-docker.md)). The image is built and started
in CI, but the Compose file has not been exercised on this project's VPS.

## The MCP surface

Tools are static on purpose: several clients cache `tools/list` and some do not
support dynamic discovery.

| Tool | What it does |
| --- | --- |
| `colab_status` | OAuth state, subscription, runtimes, GPU availability, policy |
| `colab_ensure_runtime` | Reuse an eligible runtime, else create one; resumable |
| `colab_execute` | Ensure runtime + session, run Python with persistent state |
| `colab_reattach_execution` | Keep waiting for a running execution; safe after restarts |
| `colab_upload_file` | Local transfer root → Colab, chunked |
| `colab_download_file` | Colab → local transfer root, Range-resumed, optional SHA-256 check |
| `get_subscription` | Colab tier |
| `list_runtime_specs` | Eligible specs only (variant, accelerator, shape) |
| `list_runtimes` / `get_runtime` | Inventory and connection info |
| `create_runtime` | Explicit spec creation with idempotent `requestId` |
| `create_session` / `list_sessions` / `delete_session` | Kernel session control |
| `execute_code` | Low-level execution with resumable `executionId` |

`delete_runtime` is hidden unless `EXPOSE_DELETE_RUNTIME=true`; the gateway
never deletes a runtime on its own. Full reference:
[docs/tools.md](docs/tools.md).

## Configuration

Everything is environment variables, validated at boot. `npm run init` writes a
complete `.env`; [.env.example](.env.example) documents every value and
[docs/configuration.md](docs/configuration.md) explains the trade-offs.

The four that matter most:

```dotenv
PUBLIC_BASE_URL=https://colab.example.com   # what clients will use
AUTH_BEARER_TOKENS=<48 random bytes>        # inbound auth
REQUIRE_HTTPS=true                          # false only on a trusted LAN
COLAB_REQUIRE_GPU=true                      # never silently run on CPU
```

Inbound auth is a bearer token, not Google OAuth. Google OAuth is the
outbound leg. Keeping them separate is what lets a client that only supports
static tokens use Colab at all.

## Security posture

- Bearer tokens compared in constant time; `401` includes a proper
  `WWW-Authenticate: Bearer` challenge.
- Google credentials encrypted with AES-256-GCM and an AAD; the database alone
  is not enough to use them.
- OAuth uses PKCE S256, single-use CSRF state, `access_type=offline` and a
  10-minute TTL.
- Admin endpoints are loopback-only and require a separate `ADMIN_TOKEN`;
  the shipped nginx/Caddy configs return `404` for `/admin`.
- Host and Origin allow-lists fail closed, request bodies and rates are capped,
  and concurrent executions on one kernel are leased (`SESSION_BUSY`).
- Path traversal is rejected locally and remotely; transfers stay inside
  `TRANSFER_ROOT` and the `content` prefix.
- Logs are structured JSON with tokens, secrets, code and headers redacted.

Read [SECURITY.md](SECURITY.md) for the threat model and what to rotate.

## Documentation

Start with the tutorial for your deployment, then use the reference.

| | |
| --- | --- |
| **Tutorials** | [Zero to first GPU call](docs/tutorial-zero-to-gpu.md) · [Local](docs/deploy-local.md) |
| **How-to** | [Domain](docs/deploy-domain.md) · [Public IP](docs/deploy-public-ip.md) · [Private IP](docs/deploy-private-ip.md) · [Docker](docs/deploy-docker.md) · [Cloudflare Tunnel](docs/deploy-cloudflare-tunnel.md) · [Google OAuth](docs/google-cloud-setup.md) · [Mistral connector](docs/mistral-connector.md) |
| **Reference** | [Configuration](docs/configuration.md) · [Tools](docs/tools.md) · [HTTP API](docs/http-api.md) · [CLI](docs/cli.md) |
| **Explanation** | [Architecture](docs/architecture.md) · [Runtime lifecycle](docs/runtime-lifecycle.md) · [Recovery](docs/recovery.md) |
| **Operations** | [Troubleshooting](docs/troubleshooting.md) · [Test report](docs/test-report.md) · [Upgrading](docs/upgrading.md) |
| **اللغة العربية** | [الفهرس](docs/ar/README.md) |

## Tests

```bash
npm test
```

39 integration tests run against an in-process mock of both the Colab MCP
server and the runtime file proxy. They cover auth, the static tool surface,
GPU eligibility (including the ineligible-spec regression), kernel state,
resumable execution, restart recovery, concurrency leases, runtime loss,
OAuth/PKCE, encrypted storage, refresh, chunked upload, Range resume, path
confinement, rate limits and health checks.

```bash
npm run healthcheck     # local readiness, exits non-zero when not ready
npm run smoke -- --url https://colab.example.com/mcp
```

## Limitations

- Colab quotas, GPU availability and account restrictions are Google's; the
  gateway reports them, it cannot bypass them.
- The upstream MCP server is stateless, so this project owns all state.
- Model Context Protocol is young; pinned versions are deliberate and upgrades
  should run the full suite.
- `node:sqlite` requires Node 24+.

## License

MIT. See [LICENSE](LICENSE).
