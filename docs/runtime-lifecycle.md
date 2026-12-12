# Runtime, session and execution lifecycle

Three different things with similar names. The distinction is the whole reason
this project is not a thin proxy.

```
runtime  ── a Colab VM (accelerator, shape, quota)
  └── session  ── a Jupyter kernel on that VM (variables, imports, cwd)
        └── execution ── one run of one code string (resumable)
```

- **Runtime** state is Google's. It survives gateway restarts but not Colab's
  reclamation. The gateway persists its name so it can find it again.
- **Session** state is the kernel. Restarting the *gateway* does not touch it.
  Restarting the *runtime* destroys it.
- **Execution** state is ours. It records what was run and whether the result
  was collected, so a timeout does not become a duplicate run.

## Runtime selection

```
ensure_runtime
  ├── list_runtimes
  │     └── drop entries Colab no longer has (mark missing, never delete)
  ├── match requested accelerator / GPU policy / shape
  │     └── found → reuse (LRU among equals)
  └── not found
        ├── allow_create? ──no──▶ NO_RUNTIME
        └── list_runtime_specs
              ├── only specs with eligible == true
              ├── filter by variant/shape/accelerator, then preference order
              └── create_runtime(requestId = persisted UUID)
                    ├── ready → store connection info
                    └── deadline/timeout → status=creating
```

Key invariants:

- **Eligibility is explicit.** `eligible` must be `true`; a missing flag is
  treated as false. Google omits the flag for specs your account cannot use.
- **No silent CPU.** With `COLAB_REQUIRE_GPU=true` and
  `COLAB_ALLOW_CPU_FALLBACK=false`, a CPU runtime is never substituted. The
  call fails with `GPU_UNAVAILABLE`.
- **Idempotent creation.** The `requestId` is stored before the upstream call.
  A retry with the same spec resumes the same Colab request instead of
  allocating a second runtime.
- **Never delete.** The gateway does not call `delete_runtime` unless the tool
  is explicitly exposed and the caller asks.

## Session selection

`colab_execute` names sessions deterministically from runtime + purpose, so
`purpose: "training"` twice gives the same kernel. Before reuse the gateway
confirms with `list_sessions` that it still exists; if the runtime was
reclaimed, the session row is closed locally and a new one is created.

`create_session` with an explicit `sessionId` is idempotent: the same ID returns
the existing session.

## Execution

```
execute(code, session, executionId)
  ├── acquire lease session:<name>            ── busy ──▶ SESSION_BUSY
  ├── execution row: uuid, code_sha256, running
  ├── upstream execute with wait budget
  │     ├── finished ──▶ store output, release lease
  │     ├── deadline ──▶ status=running, release lease, keep row
  │     └── NOT_FOUND ──▶ RUNTIME_LOST (no automatic re-run)
  └── failure ──▶ mark failed, release lease
```

- A **lease** is a row with a TTL, not an in-memory lock. A crash cannot leave
  a kernel locked forever; startup prunes expired leases.
- **Reattach** repeats the *same* upstream call with the same session and
  execution ID. Colab returns the pending result; the code does not run twice.
- A finished result is stored once. Reattaching afterwards returns it from
  SQLite and makes no upstream call.
- **Runtime loss** is not retried silently because code may have side effects.
  `retry_on_runtime_loss=true` is an explicit opt-in for idempotent work.

## What the model should do

1. `colab_status` — see what exists.
2. `colab_execute` — let the gateway ensure runtime and session.
3. If `status=running`, call `colab_reattach_execution` with the same
   `execution_id`.
4. Never submit new code to a busy kernel; use another `purpose` if you need
   parallelism, and remember each runtime has finite memory.
5. Close sessions you created when a task is finished (`delete_session`).

## Examples

```python
# cell 1
import torch
model = None
```

```python
# cell 2 — same kernel, variables still there
print(torch.cuda.is_available())
```

Two `colab_execute` calls with the same `purpose` share that state. A different
`purpose` gets a different kernel on the same runtime.
