# Deploy with Docker

The image is a two-stage build on `node:24-alpine`, runs as the unprivileged
`node` user, and keeps all state in a volume.

> [!WARNING]
> The image build and container start are exercised in CI, but the Compose file
> has **not** been tested on the maintainer's VPS (no Docker there). Treat it as
> a reviewed template, not a battle-tested artifact.

---

## 1. Configure

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm run init -- --url https://colab.example.com
```

Edit `.env`:

- keep `HOST=127.0.0.1` only if you use host networking; Compose overrides it
  to `0.0.0.0` inside the container,
- `DB_PATH` and `TRANSFER_ROOT` are overridden to `/data`, so leave them,
- add `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and either finish the browser
  flow or paste `GOOGLE_REFRESH_TOKEN`.

## 2. Start

```bash
docker compose up -d --build
docker compose logs -f
```

The service is published on `127.0.0.1:8787` only. Put nginx or Caddy in front
on the host, or change the port mapping if another reverse-proxy container must
reach it.

## 3. Authorize Google

With a public HTTPS URL, run the authorization helper **inside** the container.
The admin endpoint only accepts loopback peers, and a published Docker port is
not loopback from the host's point of view:

```bash
docker compose exec colabridge node scripts/google-authorize.js
```

Open the printed URL as the Colab-owning account. The callback reaches the
container through the public URL.

Without one, run the loopback helper on your laptop and add
`GOOGLE_REFRESH_TOKEN` to `.env`, then `docker compose up -d` again.

## 4. Verify

```bash
curl -s http://127.0.0.1:8787/health/ready | jq
docker compose exec colabridge node scripts/smoke-mcp.js
```

## What the image does

| Setting | Value |
| --- | --- |
| Base | `node:24-alpine` |
| User | `node` (uid 1000) |
| Data | `/data` volume: `state.db`, `transfers/` |
| Port | 8787 |
| Healthcheck | `GET /health/live` every 30 s |
| Extra hardening | read-only rootfs, `no-new-privileges`, all caps dropped, `tmpfs /tmp` |

Because the root filesystem is read-only, do not point `DB_PATH` or
`TRANSFER_ROOT` anywhere outside `/data`.

## When Docker is not available

Use systemd: [domain](deploy-domain.md), [public IP](deploy-public-ip.md),
[private IP](deploy-private-ip.md), or [localhost](deploy-local.md).
