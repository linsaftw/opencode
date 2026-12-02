# Idle CPU and memory of a booted server (2026-12-02)

Base SHA: `60c3eb61a3`. Binary: `packages/cli/dist-after/cli-linux-x64/bin/opencode`. Isolated
`HOME`/`XDG_*`, closed proxies, private port, **no client attached at all**. Nothing installed,
nothing restarted, the developer's live service is never contacted.

## Result: idle is already cheap, and I1 as a CPU item is closed

```bash
bash scripts/perf/binary-idle-cpu.sh <binary> 90 2 <dir>
```

Samples are `/proc/<pid>/stat` utime+stime every 5 s for 90 s, plus `VmRSS` and context switches.

| run | 0-30 s | 30-60 s | 60-90 s | steady state | vcsw / 90 s |
|---|---|---|---|---|---|
| 1 | 0.250 s (0.83%) | 0.020 s (0.07%) | 0.040 s (0.13%) | **0.07-0.13% of one core** | 655 |
| 2 | 0.310 s (1.03%) | 0.030 s (0.10%) | 0.040 s (0.13%) | **0.10-0.13% of one core** | 649 |

The first 30 s carries a one-time post-ready settle (0.25-0.31 s). After that, an idle server burns
**~0.02-0.04 CPU s per 30 s**, i.e. roughly 1 part in 1000 of a core.

RSS **decreases** while idle and then plateaus:

| run | start | end | peak |
|---|---|---|---|
| 1 | 157.4 MB | 149.6 MB | 157.7 MB |
| 2 | 158.9 MB | 147.8 MB | 158.8 MB |

So there is no idle memory growth to fix and no retention leak: the process sheds ~9 MB of
startup transients and holds flat.

Context switches are ~7 per second (655 / 90 s), which is ordinary timer granularity, not a spin.
There is no timer-churn or watcher-churn defect to remove at idle.

## Independent confirmation and where the residual goes

A second set of runs at the same base SHA reproduced the result and separated it from the Bun
runtime floor:

- 300 s, per-30 s buckets: `0.34, 0.22, 0.19, 0.10, 0.08, 0.05, 0.02` CPU s, then flat
  **0.02-0.03 s per 30 s (0.07-0.10 % of one core)** for the remaining ~4 minutes; RSS 159 MB to
  145 MB, monotone down, no rise.
- A cached Location (one authenticated `/api/session` request, then 120 s settle, TTL 60 min so the
  Location stays cached and the 1 min sweep stays armed) costs **35 ticks / 300 s = 0.035 s
  (0.12 %)**, statistically identical to the empty server. The sweep therefore does not measurably
  add idle cost while its config-version cache is warm.
- Control: a bare `Bun.serve` with a no-op handler and no opencode code idles at **0.066 %** of one
  core. The server's `0.07-0.13 %` is at that floor; the JS work is ~6 profile samples per 10 s.

Per-thread attribution at steady state shows the ceiling is GC and JIT, not application timers: the
only recurring events are the V8-style `mi-scavenger` and `HeapHelper` threads plus one `opencode`
tick, together well under one tick per second. A deterministic small burst near t+126 s (+6 ticks,
-4 MB RSS) is a scavenge, not a scheduled loop.

Loop inventory for a booted, client-less server (interval and owner):

| loop | interval | owner | idle cost |
|---|---|---|---|
| location idle sweep | 1 min, armed only while a Location is cached | `location-activity.ts` | measurement above shows no measurable cost |
| automation lease/doorbell loop | 30 s `MAX_SLEEP`, doorbell-resumed | `automation.ts` | zero writes while no automation rows exist (strace: no `pwrite64` after boot) |
| file-watch sweep | 5 min | `filesystem/file-watch.ts` | none with no watches |
| project archive sweep | 1 h | `project.ts` | none |
| shell output cleanup | 1 h | `shell.ts` | none |
| models.dev refresh | 1 h | `models-dev.ts` | none |
| log trim | 1 h | `util/observability/logging.ts` | none |
| home-memory | 1 h | `plugin/home-memory.ts` | none |
| SSE heartbeat | 15 s | `server/event-feed.ts` | only with a subscribed client; none idle |
| provider polls (opencode/xai/copilot/local/azure) | seconds-to-minutes | `plugin/provider/*` | only after that provider is used |
| warming ping | cache TTL × 0.9 | `plugin/warming.ts` | only for a session that requested with warming on |
| reference git refresh | 1 h | `reference.ts` | only while a git reference exists |

No loop is pure waste, so nothing was changed: the only deltas are GC and JIT runtime threads that
no application edit can remove.

## What this rules out

The recorded live-service figure of ~92% CPU **is not idle overhead**. An idle server is ~0.1% of a
core, so essentially all of that 92% is attributable to work someone requested — and the largest
recorded consumer is the out-of-repo context-mode plugin indexing into an 8.14 GB SQLite FTS5 index
on the server's single JS thread (`LOG.md`, 124 MB/s of `read()`).

Consequence for the campaign: there is no "idle CPU" win available in this repository. Effort belongs
on per-operation cost (history reads, paging, rendering), which is what the other agents own.

## Method note

This is a real compiled binary measured by pid from `/proc`, not a profile. No frame attribution is
involved, so none of the earlier gappy-profile pitfalls apply.

The binary is `packages/cli/dist-perf/cli-linux-x64/bin/opencode` (built at `fd9fc76bd4`); the
`dist-after` path in the committed header is stale. `perf record` is unavailable here
(`perf_event_paranoid=4`) and `ptrace_scope=1` blocks attaching `strace` to a running pid, so the
syscall and per-thread traces were taken with `strace -f` launching the server itself, against its
own isolated `HOME`/`XDG_*` tree. The developer's live service was never contacted.
