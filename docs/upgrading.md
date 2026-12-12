# Upgrading

The state format is versioned in SQLite `meta`; migrations run automatically at
boot. The intended upgrade is: pull, install, restart, check readiness.

---

## Standard upgrade

```bash
cd /opt/colabridge
sudo git fetch --tags
sudo git checkout v1.x.y          # or: git pull
sudo npm ci --omit=dev --ignore-scripts --no-audit --no-fund
sudo systemctl restart colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke
```

Docker:

```bash
git pull
docker compose up -d --build
docker compose logs --tail 50
```

## Before you upgrade

1. Back up the database and env (see [recovery](recovery.md)):
   ```bash
   sudo -u colabridge sqlite3 /var/lib/colabridge/state.db \
     "VACUUM INTO '/var/backups/colabridge/pre-upgrade.db'"
   sudo cp /etc/colabridge/colabridge.env /var/backups/colabridge/env
   ```
2. Read [CHANGELOG.md](../CHANGELOG.md) for breaking changes.
3. If a release changes `CREDENTIAL_ENCRYPTION_KEY` semantics, do not upgrade
   without a plan; losing the key means re-authorizing Google.

## Compatibility promises

- **Env names.** `MISTRAL_BEARER_TOKENS` and `MISTRAL_BEARER_TOKEN` remain
  accepted; `AUTH_BEARER_TOKENS` is preferred. Old env files keep working.
- **DB path.** Both `/etc/colabridge/colabridge.env` and the legacy
  `/etc/colab-mcp/colab-mcp.env` are discovered.
- **Encrypted credentials.** A database written before the rename is decrypted
  with the legacy AAD and re-encrypted with the current one on first read.
- **Tool names.** The static list is stable within a major version. Removing a
  tool is a breaking change.

## Rolling back

```bash
sudo systemctl stop colabridge
sudo cp /var/backups/colabridge/pre-upgrade.db /var/lib/colabridge/state.db
sudo rm -f /var/lib/colabridge/state.db-wal /var/lib/colabridge/state.db-shm
sudo git checkout v1.old.y
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl start colabridge
```

A newer schema may not open in an older binary. Restoring the pre-upgrade
database is the reliable rollback.

## Node version

`node:sqlite` requires Node 24+. Check with `node --version`. If you use nvm,
the systemd unit must point at the right binary:
`ExecStart=/usr/bin/node ...` in the shipped unit. Update it if your Node lives
elsewhere, then `systemctl daemon-reload`.

## Zero-downtime upgrades

Not provided. A restart drops in-flight streaming responses, but:

- stored executions keep running on Colab,
- clients can reattach after reconnect,
- leases are pruned on boot.

For a maintenance window, stop new tool calls first, wait for
`/admin/status` to show no `running_executions`, then restart.

## Versioning

Semantic versioning:

- **major** — env removal, tool removal/rename, incompatible DB change,
- **minor** — new tool, new env var, new deployment target,
- **patch** — fixes, docs, dependency bumps.

Pin a tag in production and upgrade deliberately.
