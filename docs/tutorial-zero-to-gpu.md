# Tutorial: zero to your first GPU call

This is the shortest path that ends with real Python running on a real Colab
GPU, called through the gateway. It assumes a Linux machine with a public
domain; if you do not have one, use [local](deploy-local.md) or
[private IP](deploy-private-ip.md) instead and come back for the URL step.

Time: about 20 minutes, most of it in the Google Cloud console.

---

## 1. Install Node.js 24

```bash
node --version      # must be v24 or newer
```

If it is older, install from [nodejs.org](https://nodejs.org/en/download) or
with `nvm install 24`.

## 2. Get the code and generate secrets

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init -- --url https://colab.example.com
```

`npm run init` writes `.env` (mode 600) with a random bearer token, admin
token and encryption key, and prints the token. Keep that output.

## 3. Create the Google OAuth client

Follow [Google Cloud setup](google-cloud-setup.md) sections 1–4. You need:

- the Colab API enabled in a project,
- the `https://www.googleapis.com/auth/colaboratory` scope on the consent
  screen,
- a **Web application** OAuth client whose redirect URI is exactly
  `https://colab.example.com/oauth/google/callback`.

Put the client ID and secret in `.env`:

```dotenv
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
```

> [!TIP]
> No public HTTPS URL? Create a **Desktop** OAuth client instead and run
> `npm run google:token`. It prints a `GOOGLE_REFRESH_TOKEN` you can paste into
> `.env`. No callback is ever exposed.

## 4. Put TLS in front

The app binds `127.0.0.1:8787`. Use the provided nginx template:

```bash
# 1. Temporary HTTP vhost so Let's Encrypt can validate the domain.
sudo mkdir -p /var/www/html
sudo cp deploy/nginx/colabridge-http.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/colab.example.com/g' /etc/nginx/sites-available/colabridge
sudo ln -sf /etc/nginx/sites-available/colabridge /etc/nginx/sites-enabled/colabridge
sudo nginx -t && sudo systemctl reload nginx

# 2. Issue the certificate. Renewals keep using webroot.
sudo certbot certonly --webroot -w /var/www/html -d colab.example.com

# 3. Replace the bootstrap with the TLS vhost.
sudo cp deploy/nginx/colabridge.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/colab.example.com/g' /etc/nginx/sites-available/colabridge
sudo nginx -t && sudo systemctl reload nginx
```

Or use Caddy: `COLABRIDGE_DOMAIN=colab.example.com caddy run --config deploy/caddy/Caddyfile`.
Full details in [domain deployment](deploy-domain.md).

## 5. Start the gateway

```bash
npm start
```

In a second terminal:

```bash
npm run healthcheck
```

`not_ready` with `google account is not authorized` is expected — you have not
authorized yet. Anything else (database, port) means fix that first.

## 6. Authorize Google once

```bash
npm run google:authorize
```

If your `.env` is not in the current directory, pass it:
`ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize`.

Open the printed URL in a browser signed in to the Google account that owns the
Colab subscription. Approve the single Colab scope. The page says
**Google authorization stored**. Run `npm run healthcheck` again; it should now
return `"status": "ready"`.

## 7. Smoke test

```bash
npm run smoke
```

This is an MCP client: it initializes, lists tools, and calls `colab_status`.
You should see your Colab tier and the runtime list. Then create a GPU:

```bash
npm run smoke -- --call colab_ensure_runtime --args '{"refresh":true}'
```

Expect `status: "ready"` and an accelerator such as `T4`. Finally run code:

```bash
npm run smoke -- --call colab_execute --args '{"code":"import torch; print(torch.cuda.get_device_name(0))"}'
```

If you see a GPU name in the output, the whole path works. The next call can
reuse the same kernel:

```bash
npm run smoke -- --call colab_execute --args '{"code":"print(torch.cuda.is_available())"}'
```

## 8. Connect your client

Point Mistral, Claude, Cursor or any MCP client at:

```
https://colab.example.com/mcp
```

with header `Authorization: Bearer <token from step 2>`. See
[Mistral connector](mistral-connector.md) for the exact fields.

## 9. Make it survive a reboot

Stop the foreground process (`Ctrl+C`) and install the service:

```bash
sudo useradd --system --home /opt/colabridge --shell /usr/sbin/nologin colabridge
sudo mkdir -p /opt/colabridge /var/lib/colabridge /etc/colabridge
sudo cp -r . /opt/colabridge            # or git clone there
sudo cp .env /etc/colabridge/colabridge.env
sudo chown root:colabridge /etc/colabridge/colabridge.env
sudo chmod 640 /etc/colabridge/colabridge.env
sudo chown -R colabridge:colabridge /var/lib/colabridge /opt/colabridge
sudo cp deploy/systemd/colabridge.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge
```

The unit runs from `/opt/colabridge` with `DB_PATH=/var/lib/colabridge/state.db`
and `TRANSFER_ROOT=/var/lib/colabridge/transfers`; add those two lines to
`/etc/colabridge/colabridge.env` before starting.

## Done

- Health: `curl -s http://127.0.0.1:8787/health/ready`
- Logs: `journalctl -u colabridge -f`
- Doctor: [troubleshooting](troubleshooting.md)

Continue with [architecture](architecture.md) to understand what you just
deployed, or [tools](tools.md) to see everything the model can call.
