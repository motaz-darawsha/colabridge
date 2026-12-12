# Deploy with Cloudflare Tunnel (no open ports)

Cloudflare Tunnel gives you an HTTPS hostname without a public IP, port
forwarding, or a certificate on the box. It is the best option when the host is
behind NAT or you do not want to expose anything.

Resulting URL: `https://colab.example.com/mcp`

---

## 1. Run the gateway locally

Follow [localhost](deploy-local.md) to get `npm start` working on
`127.0.0.1:8787`, including Google authorization. The tunnel only forwards
traffic; it changes nothing about the app.

One difference: set `PUBLIC_BASE_URL` to the final public hostname, because the
OAuth redirect is built from it.

```dotenv
PUBLIC_BASE_URL=https://colab.example.com
GOOGLE_REDIRECT_URI=https://colab.example.com/oauth/google/callback
```

## 2. Install cloudflared

```bash
# Debian/Ubuntu
curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
  | sudo tee /usr/share/keyrings/cloudflare-main.gpg >/dev/null
echo "deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main" \
  | sudo tee /etc/apt/sources.list.d/cloudflared.list
sudo apt update && sudo apt install -y cloudflared
```

## 3. Create the tunnel

```bash
cloudflared tunnel login          # browser, pick the zone
cloudflared tunnel create colabridge
cloudflared tunnel route dns colabridge colab.example.com
```

The `create` output prints the tunnel UUID. Put it and the hostname into the
provided config:

```bash
sudo mkdir -p /etc/cloudflared
sudo cp deploy/cloudflared/config.yml.example /etc/cloudflared/config.yml
sudo sed -i 's/REPLACE_WITH_TUNNEL_UUID/<uuid>/g' /etc/cloudflared/config.yml
sudo sed -i 's/colab.example.com/colab.example.com/g' /etc/cloudflared/config.yml
```

## 4. Run as a service

```bash
sudo cloudflared service install
sudo systemctl enable --now cloudflared
sudo systemctl status cloudflared --no-pager
```

`cloudflared` dials out to Cloudflare, so no inbound firewall rule is needed.
You can close 80/443 entirely.

## 5. Authorize and verify

```bash
npm run google:authorize
npm run smoke -- --url https://colab.example.com/mcp
curl -s https://colab.example.com/health/ready | jq
```

## 6. Client config

```
https://colab.example.com/mcp
Authorization: Bearer <AUTH_BEARER_TOKENS>
```

## Notes

- **Block `/admin/*` at the tunnel.** `cloudflared` connects from `127.0.0.1`,
  so the app's loopback check passes; without the explicit 404 ingress rule in
  the provided config, `/admin` would be reachable with `ADMIN_TOKEN`. The
  example config blocks it before the catch-all route. Run admin commands on
  the host.
- Cloudflare's proxy has an idle timeout. The default execution wait is 50 s and
  the gateway returns a resumable `executionId` well before it; reattach handles
  the rest.
- If you also run nginx on the same host for other sites, remember the tunnel
  points straight at `127.0.0.1:8787` and bypasses nginx.
