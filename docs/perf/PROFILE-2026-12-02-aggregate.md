# Aggregate CPU baseline (2026-12-02)

Base SHA: `3ff9663c11` (dev, = origin/dev at measurement time).
Machine: this workstation, Bun 1.4.5, Effect 4.1.0, OpenTUI 0.9.12.
All runs use isolated `HOME`/`XDG_*`, an empty config, `--model none/none`, closed proxies, and a
private port. No live daemon is contacted and no installed executable is replaced.

## Why this document exists

The campaign target is an 8-10x reduction in *aggregate runtime CPU*. Every optimization so far was
measured with a scoped microbenchmark. Those cannot be added together, so this document establishes
the only two numbers that can be compared end to end: process-tree CPU for one complete standalone
turn, and process CPU for a bare service boot.

## Command

```bash
bash scripts/perf/run-standalone-cpu.sh 3 <work-dir>          # standalone turn
bash scripts/perf/run-standalone-cpu.sh 3 <work-dir> 0 1      # serve boot only
```

`run-standalone-cpu.sh` reports `/usr/bin/time` rusage for the waited-for tree (CLI parent plus its
serve child), so short-lived children are included rather than missed by `/proc` sampling.

## Results — source run (`bun packages/cli/src/index.ts`)

| mode | runs | tree user s | tree sys s | wall s |
|---|---|---|---|---|
| standalone turn | 3 | 5.06, 5.15, 4.87 | 0.83, 0.71, 0.66 | 4.78, 3.73, 3.46 |
| serve boot | 3 | — | — | — |

| mode | runs | cpu s | ready ms |
|---|---|---|---|
| serve boot | 3 | 2.40, 2.67, 2.35 | 1652, 1873, 1624 |

Median standalone tree CPU is about **5.8 s**; median boot is about **2.5 s**, which is roughly 43%
of the whole invocation.

## Not yet valid for production claims

A source run pays Bun's TypeScript transpile. `docs/perf/LOG.md` records that a compiled binary's
`serve --stdio` boot is **1.14 s CPU median** (empty config), while the source run is 3.28 s, with
64% of the source cost being transpile the binary does not pay. The numbers above are therefore an
upper bound for boot and must be replaced by a compiled-artifact measurement before any boot
optimization is claimed.

An isolated `--single` build was produced for that purpose at `packages/cli/dist-perf`. It is a
benchmark artifact only; it is not installed and does not replace any executable.

## Profile composition of the source serve boot

`bun scripts/perf/cpuprofile-shares.ts` and `cpuprofile-callers.ts` over the serve child's profile:

| share | frame | caller |
|---|---|---|
| 24.4% | `isDestroyed` / `isReadable` (`internal:streams/utils`) | stream utilities |
| 24.3% | `writeAllChunk` (`@effect/platform-node-shared` NodeFileSystem:306) | `flush` at `effect/dist/Logger.js:941` |
| 12.6% | `next` | `packages/client/src/shared-events.ts:41` |
| 10.0% | `lifecycle` | `packages/cli/src/run/noninteractive.ts:210` |
| 5.5% | `requestOptions` | `packages/cli/src/session-target.ts:212` |

## Retraction: that table is not a CPU composition

The shares above were **wrong** and must not be used to choose work. A paired follow-up test measured
boot and a full turn with `OPENCODE_LOG_LEVEL=INFO` versus `ERROR`, ten and six alternating pairs:

| mode | INFO median cpu s | ERROR median cpu s | paired delta |
|---|---|---|---|
| idle boot | 2.29 | 2.18 | +0.065 median, sign flips in 5/10 pairs |
| full turn | 4.89 | 4.73 | +0.238 mean, 2/6 negative |

A bare boot emits **four** log lines, **562 bytes** total. `/proc/<pid>/io` is byte-identical between
INFO and ERROR (`wchar` 14.5 MB, `syscw` 1686), so the write volume is database pages, not logging.

The cause of the bogus shares: in a 3833 ms profile, **three samples over 400 ms carried 61% of
weighted time**, and each top "frame" in the table above is a **single sample**. `writeAllChunk`
appears once, during one 930 ms gap. Those are profiler or scheduler stalls, not accumulated self
time.

The real visible owners after discarding gap samples are module `require`, models.dev catalog
rebuild, and a **~1.2 s `SqliteClient.all` schema-bootstrap stall** that also appears at
`OPENCODE_LOG_LEVEL=ERROR`.

## Correctness finding

`packages/core/test/session-persistence-rows.test.ts` > "keeps a fixed session event sequence
byte-identical" fails at `3ff9663c11` with a clean working tree (`0 pass, 1 fail`). It is not caused
by any optimization in this campaign. It compares stored assistant row `data` against an expectation
containing a merged `content` array and receives a single entry instead. Either the stored shape is
correct and the expectation is stale, or projection lost parts; this is unresolved and tracked
separately.
