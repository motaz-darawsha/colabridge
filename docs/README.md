# Documentation

Organized by what you are trying to do. Start at the top if you are new.

## Learn

| Page | What it covers |
| --- | --- |
| [Tutorial: zero to GPU](tutorial-zero-to-gpu.md) | Clone to a real GPU call, step by step |
| [Architecture](architecture.md) | Topology, request flow, OAuth, schema, error taxonomy |
| [Runtime lifecycle](runtime-lifecycle.md) | Runtime vs session vs execution, and why it matters |

## Deploy

| Page | Shape |
| --- | --- |
| [Domain](deploy-domain.md) | `https://colab.example.com` behind nginx or Caddy |
| [Public IP](deploy-public-ip.md) | `https://203.0.113.10` without DNS |
| [Private IP](deploy-private-ip.md) | `http://192.168.1.20:8787` on a LAN/VPN |
| [Localhost](deploy-local.md) | `http://127.0.0.1:8787` |
| [Docker](deploy-docker.md) | Compose, image, volume |
| [Cloudflare Tunnel](deploy-cloudflare-tunnel.md) | Public hostname with no open ports |
| [Google Cloud setup](google-cloud-setup.md) | API, consent screen, OAuth client, first grant |

## Configure and use

| Page | What it covers |
| --- | --- |
| [Configuration](configuration.md) | Every environment variable and its trade-offs |
| [Client setup](mistral-connector.md) | Mistral, Claude, Cursor, VS Code, curl |
| [Tools](tools.md) | The 15 MCP tools, inputs, outputs, error codes |
| [HTTP API](http-api.md) | Endpoints, status codes, health, admin |
| [CLI](cli.md) | `init`, `smoke`, `healthcheck`, `google:authorize`, `google:token` |

## Operate

| Page | What it covers |
| --- | --- |
| [Troubleshooting](troubleshooting.md) | Symptom → cause → fix |
| [Recovery](recovery.md) | Backups, restarts, lost key, corruption, rebuild |
| [Upgrading](upgrading.md) | Safe upgrade, rollback, compatibility |
| [Test report](test-report.md) | What is proven, live evidence, residual risks |

## Other languages

| Language | Entry point |
| --- | --- |
| العربية | [docs/ar/README.md](ar/README.md) |
| Español | [docs/es/README.md](es/README.md) |
| Français | [docs/fr/README.md](fr/README.md) |

English is the source of truth. Translations may lag by one release; the
English page wins on any conflict.
