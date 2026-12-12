# Deploy behind a domain (nginx or Caddy)

The standard production shape: a public DNS name, a real TLS certificate, the
app on loopback.

Resulting URL: `https://colab.example.com/mcp`

---

## What you need

- A DNS `A`/`AAAA` record for `colab.example.com` pointing at the host.
- Ports 80 and 443 reachable from the internet (for HTTP-01 validation).
- Node.js 24+, nginx or Caddy.

## 1. Install the app

```bash
sudo useradd --system --home /opt/colabridge --shell /usr/sbin/nologin colabridge
sudo mkdir -p /opt/colabridge /etc/colabridge /var/lib/colabridge
sudo git clone https://github.com/motaz-darawsha/colabridge.git /opt/colabridge
cd /opt/colabridge
sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund
sudo npm run init -- --url https://colab.example.com
```

Move the generated env file and make it root-readable only:

```bash
sudo install -m 640 -o root -g colabridge .env /etc/colabridge/colabridge.env
rm .env
```

Add the state paths the systemd unit allows:

```bash
sudo tee -a /etc/colabridge/colabridge.env >/dev/null <<'EOF'
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
EOF
```

Then fill in Google credentials (see [Google Cloud setup](google-cloud-setup.md)):

```bash
sudo editor /etc/colabridge/colabridge.env
```

```dotenv
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://colab.example.com/oauth/google/callback
```

## 2. Install the systemd unit

```bash
sudo cp deploy/systemd/colabridge.service /etc/systemd/system/
sudo chown -R colabridge:colabridge /var/lib/colabridge
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge
sudo systemctl status colabridge --no-pager
```

The unit is hardened (`ProtectSystem=strict`, empty capability set, no new
privileges) and only grants write access to `/var/lib/colabridge`.

## 3a. nginx

```bash
# 1. Bootstrap HTTP vhost that serves only the ACME challenge.
sudo mkdir -p /var/www/html
sudo cp deploy/nginx/colabridge-http.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/colab.example.com/g' /etc/nginx/sites-available/colabridge
sudo ln -sf /etc/nginx/sites-available/colabridge /etc/nginx/sites-enabled/colabridge
sudo nginx -t && sudo systemctl reload nginx

# 2. Issue the certificate with webroot. The renewal config records this
#    authenticator, so renewals keep working while nginx runs.
sudo certbot certonly --webroot -w /var/www/html -d colab.example.com

# 3. Swap in the TLS vhost (it keeps the same ACME location for renewals).
sudo cp deploy/nginx/colabridge.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/colab.example.com/g' /etc/nginx/sites-available/colabridge
sudo nginx -t && sudo systemctl reload nginx
```

The bootstrap block only claims `server_name colab.example.com`, so other
vhosts keep serving. If this host has no certificate yet, the full TLS vhost
cannot pass `nginx -t`; that is why the two-step swap exists.

The template:

- redirects HTTP to HTTPS,
- proxies `/mcp` with buffering off and a 660 s read timeout (SSE + long waits),
- proxies `/oauth/google/` and `/health/`,
- returns **404 for `/admin/`** — admin is loopback-only by design.

## 3b. Caddy (alternative)

```bash
sudo cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile
sudo sed -i 's/{\$COLABRIDGE_DOMAIN:localhost}/colab.example.com/' /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Caddy obtains and renews the certificate automatically and disables response
buffering with `flush_interval -1`.

> [!NOTE]
> Do not run both on the same ports. Pick one.

## 4. Authorize Google

```bash
cd /opt/colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize
```

Open the printed URL as the Colab-owning account. The callback lands on
`https://colab.example.com/oauth/google/callback`.

## 5. Verify

```bash
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke -- --url https://colab.example.com/mcp
curl -s https://colab.example.com/health/ready | jq
```

Expect `"status": "ready"`.

## 6. Point the client

```
https://colab.example.com/mcp
Authorization: Bearer <AUTH_BEARER_TOKENS>
```

## Firewall

```bash
sudo ufw allow 80,443/tcp
sudo ufw deny 8787/tcp     # the app must stay on loopback
```

## Multiple instances

One gateway authorizes one Google account and stores one grant. For two
accounts, run two instances on different ports and different `DB_PATH`s, each
with its own vhost and bearer token.

## Updating

```bash
cd /opt/colabridge
sudo git pull
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart colabridge
```

State survives; see [upgrading](upgrading.md).
