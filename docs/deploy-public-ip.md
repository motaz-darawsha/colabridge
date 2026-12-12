# Deploy on a public IP without a domain

You have a VPS with a public IPv4 address and no DNS name. Clients want an
`https://` URL, so you need a certificate for the IP itself.

Resulting URL: `https://203.0.113.10/mcp`

---

## Pick a certificate strategy

| Option | Clients accept it? | Effort |
| --- | --- | --- |
| Let's Encrypt IP certificate | Yes | Low, if your certbot supports IP identifiers; certificates are short-lived and renewed often |
| Self-signed / private CA | Only after you install the CA in the client | Medium |
| Plain HTTP + `REQUIRE_HTTPS=false` | Yes, but traffic is unencrypted | Lowest, acceptable only on a trusted network |

Browser-based MCP clients and most hosted assistants (Mistral, Claude) **will
not** trust a self-signed certificate. If they must reach the IP, prefer an IP
certificate or put the host behind [Cloudflare Tunnel](deploy-cloudflare-tunnel.md),
which gives you a normal hostname and certificate.

## 1. Install the app

```bash
sudo useradd --system --home /opt/colabridge --shell /usr/sbin/nologin colabridge
sudo mkdir -p /opt/colabridge /etc/colabridge /var/lib/colabridge
sudo git clone https://github.com/motaz-darawsha/colabridge.git /opt/colabridge
cd /opt/colabridge
sudo npm ci --omit=dev --ignore-scripts
sudo npm run init -- --url https://203.0.113.10
sudo install -m 640 -o root -g colabridge .env /etc/colabridge/colabridge.env
rm .env
sudo tee -a /etc/colabridge/colabridge.env >/dev/null <<'EOF'
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
EOF
```

`npm run init` derives `ALLOWED_HOSTS` from the URL, so `203.0.113.10` is
accepted while arbitrary Host headers are not.

## 2. Obtain an IP certificate

Check whether your certbot exposes IP support:

```bash
certbot --help all | grep -i ip-address
```

If it does, issue through the bootstrap vhost so renewals work while nginx is
running:

```bash
sudo mkdir -p /var/www/html
sudo cp deploy/nginx/colabridge-http.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/203.0.113.10/g' /etc/nginx/sites-available/colabridge
sudo ln -sf /etc/nginx/sites-available/colabridge /etc/nginx/sites-enabled/colabridge
sudo nginx -t && sudo systemctl reload nginx
sudo certbot certonly --webroot -w /var/www/html --ip-address 203.0.113.10
```

Certificates for IP addresses are short-lived and must renew frequently; make
sure the certbot timer is active (`systemctl list-timers | grep certbot`). The
webroot authenticator is stored in the renewal config, so renewals do not need
to stop nginx.

If it does not, either upgrade certbot or use a private CA:

```bash
sudo openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout /etc/ssl/private/colabridge.key \
  -out /etc/ssl/certs/colabridge.crt \
  -subj "/CN=203.0.113.10" \
  -addext "subjectAltName=IP:203.0.113.10"
```

## 3. nginx vhost

Save as `/etc/nginx/sites-available/colabridge`:

```nginx
server {
    listen 80;
    server_name 203.0.113.10;
    location /.well-known/acme-challenge/ { root /var/www/html; }
    location / { return 301 https://$host$request_uri; }
}

server {
    listen 443 ssl;
    http2 on;
    server_name 203.0.113.10;

    # Adjust to the certificate you obtained.
    ssl_certificate     /etc/letsencrypt/live/203.0.113.10/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/203.0.113.10/privkey.pem;

    client_max_body_size 8m;

    location /mcp {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_read_timeout 660s;
        proxy_send_timeout 660s;
    }

    location /oauth/google/ {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /health/ {
        proxy_pass http://127.0.0.1:8787;
        access_log off;
    }

    location /admin/ { return 404; }
}
```

```bash
sudo ln -sf /etc/nginx/sites-available/colabridge /etc/nginx/sites-enabled/colabridge
sudo nginx -t && sudo systemctl reload nginx
```

## 4. Google OAuth for an IP

Google's web redirect URIs **do require a hostname in most consoles** and an IP
literal is often rejected. Do not fight it. Use the loopback helper instead:

1. In Google Cloud, create a **Desktop** OAuth client (no redirect URI needed).
2. On any machine with a browser:

   ```bash
   GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
   ```

   Or from the repo: `GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token`.
3. Copy the printed `GOOGLE_REFRESH_TOKEN=` line into
   `/etc/colabridge/colabridge.env`.
4. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` there too, then start the
   service. On boot the gateway imports the refresh token into SQLite
   (encrypted) and never needs it again.

> [!TIP]
> The helper uses `http://127.0.0.1:8765/oauth/callback`, which works on Google
> Desktop clients and never exposes a public callback.

## 5. Start and verify

```bash
sudo cp deploy/systemd/colabridge.service /etc/systemd/system/
sudo chown -R colabridge:colabridge /var/lib/colabridge
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge

sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke -- --url https://203.0.113.10/mcp
```

## 6. Client config

```
URL:    https://203.0.113.10/mcp
Header: Authorization: Bearer <AUTH_BEARER_TOKENS>
```

If the client validates certificates, it must trust the issuer used above. A
private CA means installing that CA in the client environment — usually not
possible for hosted assistants, which is why the tunnel option exists.

## Plain HTTP variant

Only on a trusted network:

```dotenv
PUBLIC_BASE_URL=http://203.0.113.10:8787
HOST=0.0.0.0
REQUIRE_HTTPS=false
```

Open the port in the firewall (`ufw allow 8787/tcp`) and skip nginx. Anyone who
can reach the port can attempt bearer tokens; keep them long and rotate them.
