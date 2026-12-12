# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.1] - 2026-12-12

### Fixed

- Tool error payloads expose `code` alongside the legacy `error` field, matching
  the documented contract.
- Removed `MemoryDenyWriteExecute` from the systemd unit; V8's JIT needs
  writable-executable mappings and Node would fail at startup.
- The Cloudflare Tunnel example blocks `/admin/*` before the catch-all route;
  the tunnel connects from loopback and would otherwise pass the app's guard.
- Completed and failed executions (including stored code) are pruned with
  `AUDIT_RETENTION_DAYS`; the security documentation now states that code is
  stored for reattach.
- Documented real result fields (`completed`, `gpu_runtimes`, `reattach_with`
  as a tool name) and the real wait limit (590 seconds).
- `COLAB_VARIANT` and `COLAB_SHAPE` now affect spec selection instead of being
  ignored; the default variant is empty and derived from `COLAB_REQUIRE_GPU`.
- `create_session` records its row through the manager instead of SQL in the
  tool handler.
- `delete_runtime` returns `{deleted:true}` even when the upstream result is an
  empty object.
- The systemd unit uses `/usr/bin/env node` instead of a hardcoded binary path.
- Cached runtime-proxy tokens written before the rename decrypt with the legacy
  AAD, so file transfer keeps working across an upgrade.
- Bearer tokens shorter than 32 characters fail startup instead of being
  silently discarded (which produced unexplained 401s).
- `colab_download_file` accepts an expected `sha256`, deletes the file on a
  mismatch, and reports `checksum_verified`.
- The Docker authorization flow runs the helper inside the container, where the
  admin endpoint sees a loopback peer.
- `.env.example` defaults `REQUIRE_HTTPS=true`; localhost/private-IP users opt
  out explicitly.

## [1.0.0] - 2026-12-12

### Added

- Stateless MCP gateway in front of `https://colaboratory.googleapis.com/mcp`.
- Static 15-tool surface for clients that do not support dynamic discovery.
- Required `Authorization: Bearer` inbound auth with constant-time comparison
  and a correct `WWW-Authenticate` challenge.
- Google OAuth 2.0 web-server flow with PKCE, single-use CSRF state, encrypted
  refresh tokens and automatic access-token refresh.
- `GOOGLE_REFRESH_TOKEN` import and a loopback helper (`npm run google:token`)
  for hosts without a public HTTPS callback.
- Runtime reuse before creation, GPU preference, no silent CPU fallback,
  persisted runtime/session/execution state and restart recovery.
- Resumable long-running Python through `executionId` and
  `colab_reattach_execution`.
- Per-kernel execution leases and `SESSION_BUSY` instead of overlapping runs.
- File upload/download through the official runtime proxy with chunking,
  Range resume, SHA-256 verification and path confinement.
- SQLite (WAL) persistence with encrypted credentials.
- Structured, redacted JSON logs, correlation IDs, rate limits, request-size
  limits, health endpoints and localhost-only admin endpoints.
- Docker image, Compose file, systemd unit, nginx and Caddy templates,
  Cloudflare Tunnel example.
- English and Arabic documentation, plus Spanish and French quick starts.
- 39 integration tests against a mock Colab MCP server and runtime proxy.
