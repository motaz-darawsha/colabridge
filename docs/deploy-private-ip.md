# Deploy on a private IP (LAN, VPN, home lab)

A server such as `192.168.1.20` that is reached over a trusted network. No
public DNS, no public certificate, no exposure to the internet.

Resulting URL: `http://192.168.1.20:8787/mcp`

---

## Why HTTP is fine here

The gateway normally refuses plain HTTP to prevent accidental deployment
without TLS. On a private network you knowingly opt out:

```dotenv
REQUIRE_HTTPS=false
```

Bearer tokens are still required on every request, and `/admin` is still
loopback-only. What you lose is transport confidentiality — anyone who can
sniff the LAN can read the token. If that matters, terminate TLS with
[Caddy's internal CA](deploy-domain.md) or use a VPN.

## 1. Install and configure

```bash
sudo useradd --system --home /opt/colabridge --shell /usr/sbin/nologin colabridge
sudo mkdir -p /opt/colabridge /etc/colabridge /var/lib/colabridge
sudo git clone https://github.com/motaz-darawsha/colabridge.git /opt/colabridge
cd /opt/colabridge
sudo npm ci --omit=dev --ignore-scripts
sudo npm run init -- --url http://192.168.1.20:8787
sudo install -m 640 -o root -g colabridge .env /etc/colabridge/colabridge.env
rm .env
```

Edit `/etc/colabridge/colabridge.env`:

```dotenv
HOST=0.0.0.0
PUBLIC_BASE_URL=http://192.168.1.20:8787
REQUIRE_HTTPS=false
ALLOWED_HOSTS=192.168.1.20,localhost,127.0.0.1,[::1]
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
GOOGLE_REFRESH_TOKEN=...
```

`HOST=0.0.0.0` is required so other machines can connect. The systemd unit's
`PrivateDevices`/`ProtectSystem` settings are unaffected.

## 2. Get a refresh token without a public callback

Google cannot redirect to `192.168.1.20` from the public internet. Use the
Desktop client loopback helper on a machine that has a browser:

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

Paste the printed `GOOGLE_REFRESH_TOKEN=` into the server env file. On start the
gateway exchanges it for an access token, stores the grant encrypted in SQLite
and refreshes it automatically from then on.

You could also run `npm run google:authorize` from a browser on the LAN if the
gateway is reachable at `http://192.168.1.20:8787` and you registered that exact
redirect URI — Google allows HTTP for `localhost` only, not for private IPs, so
this generally fails. The loopback helper is the reliable path.

## 3. Start

```bash
sudo cp deploy/systemd/colabridge.service /etc/systemd/system/
sudo chown -R colabridge:colabridge /var/lib/colabridge
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
```

If the firewall is on:

```bash
sudo ufw allow from 192.168.1.0/24 to any port 8787 proto tcp
```

## 4. Client config

```
URL:    http://192.168.1.20:8787/mcp
Header: Authorization: Bearer <AUTH_BEARER_TOKENS>
```

A client on the same LAN needs nothing else. A client outside the LAN needs a
VPN route to `192.168.1.0/24`.

## Optional: TLS on the private IP

Caddy can issue from its internal CA:

```
https://192.168.1.20 {
    tls internal
    reverse_proxy 127.0.0.1:8787
}
```

Then set `PUBLIC_BASE_URL=https://192.168.1.20`, `REQUIRE_HTTPS=true` and
install Caddy's root certificate on each client. Most hosted assistants cannot
do that, so this is mainly for browser/desktop clients.

## Notes

- Do not port-forward 8787 from your router to the internet. If you need
  remote access, use a VPN or [Cloudflare Tunnel](deploy-cloudflare-tunnel.md).
- Changing `PUBLIC_BASE_URL` later only affects the OAuth redirect and the
  landing page; the bearer token and stored grant stay valid.
