# Colabridge — documentación en español

> El inglés es la fuente de verdad. Si una página traduce una decisión y el
> inglés difiere, gana el inglés.

Pasarela MCP autoalojada para Google Colab: un endpoint estable, GPU real,
kernels persistentes y OAuth de Google gestionado por ti. Compatible con
Mistral, Claude, Cursor, VS Code o cualquier cliente MCP sobre HTTP.

## Empieza aquí

| Objetivo | Página |
| --- | --- |
| De cero a la primera ejecución en GPU | [Tutorial (inglés)](../tutorial-zero-to-gpu.md) |
| Dominio + HTTPS | [Despliegue con dominio (inglés)](../deploy-domain.md) |
| IP pública sin DNS | [IP pública (inglés)](../deploy-public-ip.md) |
| IP privada / LAN / VPN | [IP privada (inglés)](../deploy-private-ip.md) |
| Solo localhost | [Local (inglés)](../deploy-local.md) |
| Docker Compose | [Docker (inglés)](../deploy-docker.md) |
| Sin puertos abiertos | [Cloudflare Tunnel (inglés)](../deploy-cloudflare-tunnel.md) |
| Google Cloud y OAuth | [Configuración de Google (inglés)](../google-cloud-setup.md) |

## Referencia

| Página | Contenido |
| --- | --- |
| [Configuración (inglés)](../configuration.md) | Todas las variables de entorno |
| [Herramientas (inglés)](../tools.md) | Las 15 herramientas MCP |
| [Clientes (inglés)](../mistral-connector.md) | Mistral, Claude, Cursor, VS Code |
| [API HTTP (inglés)](../http-api.md) | Endpoints, códigos, salud |
| [Solución de problemas (inglés)](../troubleshooting.md) | Síntoma → causa → arreglo |

## Inicio rápido

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init -- --url https://colab.example.com
```

Añade `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`, coloca TLS delante y:

```bash
npm start
npm run google:authorize
npm run healthcheck
npm run smoke
```

Sin URL HTTPS pública (IP privada, NAT, laboratorio): crea un cliente OAuth de
tipo **Desktop** y ejecuta `npm run google:token` en una máquina con navegador.
Copia `GOOGLE_REFRESH_TOKEN` al entorno del servidor.

## Puntos clave

- **Entrada:** token Bearer estático para el cliente MCP.
- **Salida:** OAuth de Google con refresh token cifrado (AES-256-GCM).
- **GPU:** reutiliza runtimes, prefiere GPU y nunca cae a CPU en silencio.
- **Ejecuciones largas:** `status=running` + `execution_id`, continúa con
  `colab_reattach_execution`.
- **Archivos:** proxy oficial, trozos, reanudación por `Range`, SHA-256.

## Seguridad

Tokens comparados en tiempo constante, `/admin` solo desde loopback, listas de
Host/Origin cerradas por defecto, límites de cuerpo y tasa, y rutas confinadas.
Detalles en [SECURITY.md](../../SECURITY.md).
