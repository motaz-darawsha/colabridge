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
- **Encrypted credentials.** Google tokens and cached runtime-proxy tokens
  written before the rename are decrypted with the legacy AAD; Google tokens
  are re-encrypted with the current AAD on first read. Runtime-proxy tokens are
  short-lived and are replaced on the next refresh.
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

`node:sqlite` requires Node 24+. Check with `node --version`. The shipped unit
uses `ExecStart=/usr/bin/env node ...`, so it follows the service `PATH`. If
your Node is outside that `PATH` (some nvm/asdf installs), replace it with the
absolute binary and run `systemctl daemon-reload`.

## Zero-downtime upgrades

Not provided. A restart drops in-flight streaming responses, but:

- stored executions keep running on Colab,
- clients can reattach after reconnect,
- leases are pruned on boot.

For a maintenance window, stop new tool calls first, wait for
`/admin/status` to show no `running_executions`, then restart.

## Renaming an existing `colab-mcp` install

Releases before the rename used `colab-mcp` paths and service names. Nothing
has to change: the binary reads `/etc/colab-mcp/colab-mcp.env`, decrypts the
legacy AAD and accepts `MISTRAL_BEARER_TOKENS`. When you want the new layout:

```bash
sudo systemctl stop colab-mcp
sudo systemctl disable colab-mcp

sudo cp -a /opt/colab-mcp /opt/colabridge
sudo cp /etc/colab-mcp/colab-mcp.env /etc/colabridge/colabridge.env
sudo chown root:colabridge /etc/colabridge/colabridge.env
sudo chmod 640 /etc/colabridge/colabridge.env
sudo cp /opt/colabridge/deploy/systemd/colabridge.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge
```

Keep `DB_PATH` pointing at the old database or copy it to the new location. The
first successful token read migrates the encryption context in place. The old
nginx vhost still proxies to `127.0.0.1:8787`, so no proxy change is needed.

Verify before removing the old copy:

```bash
sudo systemctl is-active colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke
```

Rollback is `systemctl enable --now colab-mcp` after disabling `colabridge`.

## Versioning

Semantic versioning:

- **major** — env removal, tool removal/rename, incompatible DB change,
- **minor** — new tool, new env var, new deployment target,
- **patch** — fixes, docs, dependency bumps.

Pin a tag in production and upgrade deliberately.
