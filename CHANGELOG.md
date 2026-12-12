# Changelog

All notable changes are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
- 38 integration tests against a mock Colab MCP server and runtime proxy.
