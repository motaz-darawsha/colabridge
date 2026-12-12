# Recovery and backup

What survives what, and how to get back to a working state without guessing.

---

## What is persisted

| State | Where | Survives restart | Survives rebuild |
| --- | --- | --- | --- |
| Google grant (encrypted) | `state.db` → `oauth_tokens` | yes | only if the DB is kept |
| Runtimes, sessions | `state.db` | yes | only if the DB is kept |
| Executions and results | `state.db` | yes | only if the DB is kept |
| Pending creates, leases | `state.db` | yes | only if the DB is kept |
| Uploaded/downloaded files | `TRANSFER_ROOT` | yes | only if the directory is kept |
| Client bearer tokens | env | yes | only if the env is kept |
| Encryption key | env | yes | **must** match the DB |

The gateway never creates or deletes a Colab runtime during recovery. It
reconciles its local view with `list_runtimes` and marks disappeared runtimes
`missing`.

## Restart

```bash
sudo systemctl restart colabridge
sudo systemctl status colabridge --no-pager
sudo journalctl -u colabridge -n 50 -o cat
```

On boot the process:

1. opens SQLite (WAL) and runs migrations,
2. prunes expired leases,
3. logs recoverable executions (`status=running`) and pending creates,
4. imports `GOOGLE_REFRESH_TOKEN` if the DB has no grant,
5. starts listening.

A restart does **not** re-run code. A `running` execution stays `running`; use
`colab_reattach_execution`.

## The kernel survived, the gateway did not

The kernel lives in Colab, not in the process. After a restart:

```json
{"tool":"colab_reattach_execution","arguments":{"execution_id":"…"}}
```

The gateway reuses the stored session and execution ID and calls the upstream
again. If the result was already collected, it comes from SQLite.

## Google authorization lost

Symptoms: `GOOGLE_REAUTH_REQUIRED`, `/health/ready` says
`google account is not authorized`, logs mention `invalid_grant`.

```bash
cd /opt/colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize
# or, on a host without a public callback:
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

If the refresh token expired because the consent screen is in Testing mode,
publish the app first, otherwise it will happen again in 7 days.

## Encryption key lost

If `CREDENTIAL_ENCRYPTION_KEY` changed or was lost, stored credentials are
unreadable by design. There is no recovery:

1. Put the correct key back if you have it.
2. Otherwise: stop the service, delete the `oauth_tokens` row (or the whole
   `state.db` if you accept losing runtime history), start, authorize again.

```bash
sudo systemctl stop colabridge
sqlite3 /var/lib/colabridge/state.db "DELETE FROM oauth_tokens;"
sudo systemctl start colabridge
```

Back up the key with the database, never inside it.

## Database corruption

SQLite WAL recovers from most crashes. If the file is unusable:

```bash
sudo systemctl stop colabridge
sudo -u colabridge sqlite3 /var/lib/colabridge/state.db "PRAGMA integrity_check;"
```

`ok` means the file is fine and the problem is elsewhere. Otherwise restore a
backup; without one, move the file aside and start with an empty database.
Colab runtimes and the Google grant must then be re-established — runtimes are
not deleted remotely, so `list_runtimes` will find them again.

## Backup

`VACUUM INTO` produces a consistent copy while the service is running:

```bash
sudo install -d -m 0700 /var/backups/colabridge
sudo -u colabridge sqlite3 /var/lib/colabridge/state.db \
  "VACUUM INTO '/var/backups/colabridge/state-$(date -u +%Y%m%dT%H%M%SZ).db'"
```

Back up together:

- `state.db` (contains the encrypted grant),
- `/etc/colabridge/colabridge.env` (contains the key and tokens),
- `TRANSFER_ROOT` if you need the files.

Keep the backup and the env file under the same access control. A stolen DB
without the key is useless; a stolen env is not.

## Restore

```bash
sudo systemctl stop colabridge
sudo cp /var/backups/colabridge/state-YYYY....db /var/lib/colabridge/state.db
sudo chown colabridge:colabridge /var/lib/colabridge/state.db
sudo chmod 0640 /var/lib/colabridge/state.db
sudo rm -f /var/lib/colabridge/state.db-wal /var/lib/colabridge/state.db-shm
sudo systemctl start colabridge
```

Restore the matching env file first, or the key will not match.

## Disk full

The database and transfer root share a filesystem. A full disk surfaces as
`SQLITE_FULL`, failed transfers, or the process exiting.

```bash
df -h /var/lib/colabridge
du -sh /var/lib/colabridge/transfers/*
sudo find /var/lib/colabridge/transfers -name '*.part' -mtime +1 -delete
```

`MAX_TRANSFER_BYTES` caps a single file but not total storage; prune transfers
yourself. Audit rows are pruned automatically after `AUDIT_RETENTION_DAYS`.

## Rebuild from scratch

1. Install Node.js 24+ and (optionally) nginx or Caddy.
2. Clone the repo to `/opt/colabridge` and `npm ci --omit=dev`.
3. Restore `/etc/colabridge/colabridge.env` — or regenerate secrets with
   `npm run init` and accept re-authorizing Google.
4. Restore `state.db` if you kept it and the key matches.
5. `systemctl enable --now colabridge`.
6. `npm run healthcheck`, then `npm run smoke`.

If you regenerate `CREDENTIAL_ENCRYPTION_KEY`, the old database grant is dead;
delete the `oauth_tokens` row and authorize again.

## Certificate expiry

Let's Encrypt renews automatically via its systemd timer. Check:

```bash
systemctl list-timers | grep -E 'certbot|caddy'
sudo certbot renew --dry-run
```

An expired certificate looks like a client-side connection error, not a gateway
error. `curl -v https://colab.example.com/health/live` shows it immediately.
