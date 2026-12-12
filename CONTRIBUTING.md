# Contributing to Colabridge

Thanks for helping. Colabridge is a small Node.js service with a deliberately
narrow surface: HTTP in, Google Colab's hosted MCP server out.

## Development setup

Requirements: **Node.js 24+** and npm.

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init          # creates .env with random secrets
npm test
npm start             # http://127.0.0.1:8787
```

You do not need a Google account to run the test suite. Tests use an in-process
mock of the Colab MCP server and the runtime file proxy.

## Project layout

```
src/
  index.js        startup, recovery, graceful shutdown
  config.js       environment validation and defaults
  db.js           SQLite schema (node:sqlite, WAL)
  crypto.js       AES-256-GCM, constant-time compare, hashes
  errors.js       error taxonomy and MCP error mapping
  logger.js       pino with redaction
  auth/           Google OAuth, encrypted token store
  upstream/       stateless JSON-RPC/SSE client, retries
  runtime/        runtime/session/execution manager, file transfer
  mcp/            static tool definitions, HTTP app, health, OAuth
scripts/          init, authorization helpers, smoke test, healthcheck
test/             mock upstream and integration tests
deploy/           systemd, nginx, Caddy, cloudflared templates
docs/             user and operator documentation
```

## What to run before opening a PR

```bash
npm test
```

The suite must stay green. If you change the MCP surface, a configuration
default, the OAuth flow or file transfer, add or update a test in `test/`.

## Code style

- ES modules, Node built-ins first, no build step.
- Keep modules deep: a small interface over the complexity (see `src/runtime`).
- Errors go through `AppError` / `UpstreamError` so MCP clients get a stable
  `error` code instead of a raw stack trace.
- Never log tokens, authorization headers, client secrets or code bodies.
- Prefer adding a documented environment variable over a hidden constant.

## Adding an MCP tool

1. Define it in `src/mcp/tools.js` with a Zod input schema and a clear
   description (MCP clients read the description, not the source).
2. Put behaviour in `runtime/manager.js` or another module, not in the tool
   handler.
3. Return `jsonToolResult(value)` for success and let errors flow through
   `errorToToolResult`.
4. Add it to the static list and to `docs/tools.md`.
5. Add a test that calls it through the gateway, not just the module.
6. Keep the list stable: several clients cache `tools/list`.

## Commit messages

Conventional prefixes are appreciated: `feat:`, `fix:`, `docs:`, `test:`,
`chore:`. Keep the subject imperative and under ~72 characters.

## Security

Do not open a public issue for a vulnerability. See [SECURITY.md](SECURITY.md).
Never commit `.env`, tokens, certificates, database files or real domains.

## License

By contributing you agree that your contribution is licensed under the MIT
License (see [LICENSE](LICENSE)).
