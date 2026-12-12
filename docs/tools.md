# MCP tool reference

The tool list is static: `tools/list` always returns the same tools. Clients
that cache the list keep working, and clients without dynamic discovery still
see everything.

**Error convention.** A tool failure returns `isError: true` with a JSON payload
containing `error` and `code` (the same value, kept under both names for
compatibility), `message`, and sometimes `details`. Branch on `code`, not on
the message. Transport failures (bad token, bad Host, rate limit) use HTTP
status codes instead.

**Resumability.** Any tool that waits (`colab_execute`, `colab_ensure_runtime`,
`create_runtime`, `execute_code`) can return `status: "running"` or
`status: "creating"` instead of blocking. Follow up with the matching tool
rather than starting new work.

---

## High-level tools

### `colab_status`

Reports OAuth state, subscription tier, runtimes, GPU availability, eligible
specs and the gateway's own policy, plus persisted runtimes.

| Input | Type | Notes |
| --- | --- | --- |
| `refresh` | boolean | Query Colab now instead of only local state |

Returns `oauth`, `subscription`, `runtimes`, `gpu_runtimes`,
`runtime_specs`, `persisted_runtimes`, `upstream_error`, `policy` and
`checked_at` (fields are `undefined` unless `refresh` is true). Use it first in
a new conversation.

### `colab_ensure_runtime`

Reuses an eligible runtime, preferring GPU and the configured accelerator
order; creates only when nothing suitable exists. Never deletes.

| Input | Type | Notes |
| --- | --- | --- |
| `require_gpu` | boolean | Per-call override of `COLAB_REQUIRE_GPU` |
| `accelerator` | string | Require a specific accelerator, e.g. `T4`, `A100` |
| `variant` | enum | `VARIANT_CPU`, `VARIANT_GPU`, `VARIANT_TPU` |
| `shape` | enum | `SHAPE_STANDARD`, `SHAPE_HIGHMEM` |
| `allow_create` | boolean | `false` means reuse only |
| `force_new` | boolean | Skip reuse; consumes quota |
| `wait_seconds` | integer 1–590 | Create wait budget |

Returns `status: ready | creating`, the runtime and its spec. `creating`
includes a `request_id`; call again to resume the same request.

### `colab_execute` (recommended)

Ensures a runtime, reuses or creates a session, and runs Python with persistent
kernel state.

| Input | Type | Notes |
| --- | --- | --- |
| `code` | string | Python source, ≤ 1 MB |
| `session` | string | Reuse a specific `runtimes/{r}/sessions/{s}` |
| `purpose` | string ≤ 40 | Session label; same purpose reuses the same kernel |
| `execution_id` | UUID v4 | Idempotency/resume key |
| `wait_seconds` | integer 1–590 | How long this call waits |
| `retry_on_runtime_loss` | boolean | Re-run after `NOT_FOUND`; only for idempotent code |

Output shape:

```json
{
  "status": "completed",          // or "running"
  "execution_id": "…",
  "runtime": "runtimes/…",
  "session": "runtimes/…/sessions/…",
  "output": { "stdout": "…", "stderr": "" },
  "is_error": false,
  "attempts": 1
}
```

`output` is the parsed upstream result: an object, array or string depending on
the tool. While the job is still running the payload is different:

```json
{
  "status": "running",
  "execution_id": "…",
  "runtime": "runtimes/…",
  "session": "runtimes/…/sessions/…",
  "attempts": 1,
  "reattach_with": "colab_reattach_execution",
  "message": "Python is still running…"
}
```

If `status` is `running`, call `colab_reattach_execution` with the same
`execution_id` — the string in `reattach_with` is the tool name. Do not submit
different code to the same kernel; it returns `SESSION_BUSY`.

### `colab_reattach_execution`

Waits again for an execution started earlier. Safe after a gateway restart or a
client timeout, because the execution row is in SQLite.

| Input | Type | Notes |
| --- | --- | --- |
| `execution_id` | UUID v4 | Returned by `colab_execute` |
| `wait_seconds` | integer 1–590 | Wait budget for this attempt |

If the result is already stored, it is returned from SQLite with
`"cached": true` and no call to Colab.

### `colab_upload_file`

Uploads from the gateway's `TRANSFER_ROOT` to the runtime through the official
runtime proxy.

| Input | Type | Notes |
| --- | --- | --- |
| `local_path` | string | Relative to `TRANSFER_ROOT`; no traversal |
| `remote_path` | string | No leading slash, must start with `content/` by default |
| `runtime` | string | Optional; defaults to the ensured runtime |

Chunked base64, 32 MB per request by default, parent directories created.
Returns byte count, chunk count and the resolved paths.

### `colab_download_file`

Downloads from the runtime into `TRANSFER_ROOT` with Range resume. The SHA-256
is always returned; pass `sha256` to verify it.

| Input | Type | Notes |
| --- | --- | --- |
| `remote_path` | string | Must start with an allowed prefix |
| `local_path` | string | Relative to `TRANSFER_ROOT` |
| `overwrite` | boolean | Refuse to clobber by default |
| `sha256` | hex string | Expected 64-character digest; mismatch fails with `CHECKSUM_MISMATCH` and deletes the file |
| `runtime` | string | Optional |

A partial file is written as `<name>.part` and renamed only after the hash is
computed and, when supplied, verified. The result includes `sha256` and
`checksum_verified`. Retrying resumes from the existing `.part` size.

---

## Low-level Colab tools

| Tool | Input | Notes |
| --- | --- | --- |
| `get_subscription` | — | Tier only |
| `list_runtime_specs` | — | Includes `eligible`; only eligible specs can be created |
| `list_runtimes` | — | Includes `connectionInfo` expiry |
| `get_runtime` | `name` = `runtimes/{id}` | Full runtime, including connection info |
| `create_runtime` | `runtimeSpec`, optional `requestId`, `runtimeId`, `wait_seconds` | Exact spec, idempotent by `requestId` |
| `create_session` | `parent`, optional `sessionId`, `purpose` | Stable session IDs are idempotent |
| `list_sessions` | `parent` | Includes sessions opened elsewhere |
| `execute_code` | `code`, one of `session`/`runtime`, optional `executionId` | Raw upstream semantics |
| `delete_session` | `name` | Discards kernel state; files remain |

`create_runtime` accepts only specs that `list_runtime_specs` marks
`eligible: true`. An ineligible spec fails with `PERMISSION_DENIED`, which is
Google's wording for "your account cannot use this accelerator".

`delete_runtime` exists only when `EXPOSE_DELETE_RUNTIME=true`. It is
destructive, opt-in, and never called automatically.

---

## Error codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `UNAUTHORIZED` | Bad or missing bearer token | Fix the client header |
| `GOOGLE_REAUTH_REQUIRED` | Grant revoked or expired | Re-authorize Google |
| `GOOGLE_REFRESH_FAILED` | Refresh call failed | Check network/clock, then re-authorize |
| `OAUTH_NOT_CONFIGURED` | Client ID/secret missing | Finish Google Cloud setup |
| `GPU_UNAVAILABLE` | No eligible GPU and fallback disabled | Retry later or set `COLAB_ALLOW_CPU_FALLBACK=true` |
| `NO_RUNTIME` | No runtime and creation not allowed | Call `colab_ensure_runtime` |
| `RUNTIME_LOST` | Runtime disappeared mid-execution | Re-run only if idempotent |
| `SESSION_BUSY` | Another execution holds the kernel | Reattach to that execution |
| `EXECUTION_ID_REUSED` | Same ID with different code | Use a new UUID |
| `RESOURCE_EXHAUSTED` | Colab quota | Wait and retry |
| `DEADLINE_EXCEEDED` | Upstream timed out | Retry or reattach |
| `PERMISSION_DENIED` | Account cannot use the resource | Pick an eligible spec |
| `NOT_FOUND` | Runtime/session/file missing | Refresh state |
| `FILE_TOO_LARGE` | Over `MAX_TRANSFER_BYTES` | Split the file |
| `FILE_EXISTS` | Destination exists | Pass `overwrite: true` |
| `FILE_TRANSFER_FAILED` | Proxy error | Check `connectionInfo`, retry |
| `CHECKSUM_MISMATCH` | Downloaded bytes do not match `sha256` | Re-download; the file was deleted |
| `INVALID_ARGUMENT` | Bad input | Fix the call |

Full mapping lives in `src/errors.js`.

## Annotations

Every tool declares MCP annotations:

- `get_subscription`, `list_*`, `get_runtime`, `colab_status`,
  `colab_reattach_execution` → `readOnlyHint: true`
- `create_*`, `colab_ensure_runtime`, upload/download → `readOnlyHint: false`
- `execute_code`, `colab_execute`, `delete_session`, `delete_runtime` →
  `destructiveHint: true`

Clients that ask for confirmation use these hints.
