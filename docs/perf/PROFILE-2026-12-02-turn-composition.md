# Per-turn CPU composition of a streamed conversation (2026-12-02)

Base SHA: `fd9fc76bd4` (dev). Compiled artifact (NOT rebuilt): `packages/cli/dist-perf/cli-linux-x64/bin/opencode`
(Bun 1.4.5, Effect 4.1.0). Machine: this workstation. This document profiles a **real streamed
conversation** (many deltas, two `glob` tool calls, text stop) against the built binary, and reports an
exclusive composition plus CPU-per-turn and CPU-per-event.

Everything is isolated: private ports (provider 49711/49721, server 49712/49722), fresh `HOME`/`XDG_*`
tree, empty config, closed proxies. No live daemon is contacted, no install, no source change.

## Methods (which profile came from what, and the limitation)

1. **Compiled binary, real stream.** `opencode serve` pointed at `scripts/perf/fake-openai-server.ts`
   via `OPENCODE_CONFIG_CONTENT`, driven by `scripts/perf/drive-conversations.ts`. The server's own
   `SIGPROF` hook (`packages/cli/src/cpu-profile.ts`, sent with `kill -PROF`) writes a 10 s
   `.cpuprofile` to the isolated data dir. **This works on the compiled binary** — the profile is real.
   **Limitation:** the `--single` build is minified into `file:///$bunfs/root/chunk-*.js`, so every JS
   frame is `(anonymous) chunk-xxxx.js` with no readable module or line. Absolute CPU is valid; the
   attributed composition is not (the shipped `cpuprofile-composition.ts` reports 88.7%
   `async_hooks` and an empty repo section, which is an artifact of minified urls, not truth).
2. **Source server, same workload.** For an *attributed* composition I ran `bun packages/cli/src/index.ts
   serve` against the same fake provider and drove it identically. A source run pays Bun's TypeScript
   transpile **once at boot**, which is outside the profile window (the window starts after warm-up),
   so the steady-state shares match the binary's shape. This is explicitly a **source-run profile used
   only for frame attribution**; the absolute CPU-per-turn numbers come from the binary.
3. **Event-loop delay:** not obtained. The server is a separate process and exposes no loop-delay
   metric; `/proc` sampling measures scheduler jitter, not loop stalls. See "Not measured".

Raw profile files (throwaway, under `/tmp/opencode/prof-turn/`):
- binary: `r2/data/opencode/log/cpu-1058543-…cpuprofile` (560 KB, 7.32 s, 3415 samples)
- source: `src1/data/opencode/log/cpu-1064645-…cpuprofile` (980 KB, 4475 busy samples)

Harness scripts (outside the repo): `/tmp/opencode/prof-turn/run.sh` (binary) and `run-src.sh` (source).

## Raw numbers

### CPU per completed turn (compiled binary)
| run | conversations | profile window CPU | wall | cpu/turn | conv wall (mean) |
|---|---|---|---|---|---|
| r2 drive (serial) | 100 | 2.03 s (utime+stime) | 1.30 s | **20.3 ms** | 12.7 ms |
| r3 drive (serial) | 100 | 2.09 s | 1.32 s | **20.9 ms** | — |
| profile window (4-way) | 400 | 5.46 s | ~2 s | **13.7 ms** | — |

Two serial runs agree at **20.3–20.9 ms CPU per completed turn**. The 4-way window is lower per turn
(13.7 ms) because fixed per-window overhead is amortized across 4× the turns; treat ~14–21 ms as the
range. This is a *server-process* figure only (not the client driver). For reference the earlier
`reply OK` standalone tree was 2.3 s total including boot and CLI parent; one streamed turn here is
~20 ms of server CPU plus boot.

### CPU per streamed event
Each conversation = 4.04 SSE events over 404 events / 100 conversations (200 text deltas are batched
into far fewer SSE frames by the server's delta batching).
- serial: 2.03 s / 404 events = **5.0 ms CPU per SSE event** (whole-process, includes idle bookkeeping).
- window: 5.46 s / 6424 events = **0.85 ms CPU per SSE event**.

The gap is the fixed per-window cost divided by a larger event count; the window figure (0.85 ms) is the
marginal per-event cost, the serial figure (5.0 ms) includes per-turn fixed work. Neither is a clean
"cost of one delta" because the fake provider emits 200 deltas that the server coalesces.

### Event-loop delay
Not measured (see above). A 5 ms `/proc` sampler over a 20 s drive read p50 5.16 ms, p95 5.25 ms, max
12 ms — that is sampler granularity, not server loop latency, and is reported only to say it was tried.

## Exclusive CPU composition

Source-run profile, count-weighted, idle/program/root dropped. 4475 busy samples. Exclusive = leaf
frame only (each sample counted once in the bucket of its leaf). Buckets are disjoint and sum to 100%.

| bucket | exclusive share | notes |
|---|---|---|
| Effect runtime (fiber/scheduler/effect.js) | **25.5%** | `runLoop`, `effect.js:453`, `core.js` primitives, `Context.lookup`, generator resume |
| repo:core (packages/core/src) | **18.8%** | see sub-table |
| sqlite native (bun:sqlite) | **14.8%** | `prepare` 5.7%, `values` 4.5%, `all` 4.3% |
| Effect Schema AST (decode/validate) | **13.8%** | `SchemaAST.js` walk: `hasPropertySignature`, `stepProperty`, `parse` |
| other native (:0) | **8.8%** | `map`, `filter`, `Map`, `Error`, misc builtins |
| drizzle (SQL build) | **7.2%** | `collectSQL`, `buildQueryFromSourceParams`, `escapeName` |
| JS builtins native | 5.3% | |
| node internal | 2.1% | |
| JSON native | 1.0% | |
| other JS | 1.0% | |
| Text encode native | 0.9% | |
| repo:server / protocol | 0.7% | |
| sqlite driver (effect) | 0.2% | `SqliteClient.js` |
| repo:other | 0.1% | |

**Unattributed / other share:** the buckets above are mutually exclusive and total 100%, so there is
no "other" residual. What *is* unresolved is **caller attribution**: 0.0% of busy samples carry a repo
(`packages/**/src`) frame in the source profile because Effect's fibers resume from async scope and the
JS frames between the leaf and our code are effect internals. Leaf attribution is solid; "which of our
functions owns the Effect-runtime + schema + sqlite time" is only recovered for the subset below.

### repo:core exclusive frames (top)
| exclusive | frame |
|---|---|
| 2.5% | `match` `core/src/util/wildcard.ts:4` |
| 1.1% | `(anon)` `core/src/integration.ts:410` |
| 0.6% | `resolveConnections` `core/src/integration.ts:399` |
| 0.6% | `(anon)` `core/src/database/.../session.ts:120` |
| 0.4% | `project` `core/src/integration.ts:415` |
| 0.4% | `(anon)` `core/src/integration.ts:409` / `:724` |
| 0.3% each | `runner/model.ts:94`, `tool.ts:346`, `provider.ts:522/533`, `bus.ts:370`, `session.ts:357`, `canonical-json.ts:3` |

### Inclusive owner of the largest subtree
`Integration.list` (`packages/core/src/integration.ts:722`) is **16.9% inclusive** of busy time.
Inside that subtree: 53.4% Schema decode (≈9.1% of all busy), 22.4% other native, 17.2% repo:core,
5.1% Effect runtime. It is invoked from `Provider.snapshot` (`packages/core/src/provider.ts:527`),
which runs on each `available()`/`snapshot()` read — i.e. per model resolution each step. The cached
guard at `provider.ts:521-537` still calls `integrations.list()` on every entry (line 527) *before*
comparing the cache key, so the credential read and schema decode happen even on cache hit.

## Top 3 candidate optimizations

Saving model: `saving = f × (1 − 1/s)` where `f` is the accelerated fraction of turn CPU and `s` the
speedup of that fraction. Estimates are stated against the measured shares; they are not added, and the
`s` values are conservative engineering guesses, not measured.

### 1. Skip `Integration.list` in `Provider.snapshot` on a warm cache
Location: `packages/core/src/provider.ts:522-537` (call at `:527`), `Integration.list` at
`packages/core/src/integration.ts:722-724`.
Today `snapshot()` calls `integrations.list()` (credential read + Schema decode + projection) every
entry, including when `records` and connection identity are unchanged. Folding the revision/records
check ahead of `list()` (it already reads `integrations.revision()` at `:524`) skips the whole subtree
on a warm read. Target: the 16.9% inclusive subtree collapses toward the `revision()` compare.
- `f = 0.169`; assume `s ≈ 6` (only the revision compare survives) → saving ≈ `0.169 × (1 − 1/6)` ≈
  **14%** of turn CPU. Conservative `s = 4` → **12.7%**. This is the single largest attributable lever
  and matches the 2026-11-27d note at `integration.ts:711` (now `:722`). Correctness gate: credential
  writes must bump `integrations.revision()` (or invalidate `cached`).

### 2. Cache prepared statements in the effect sqlite client
Location: `node_modules/@effect/sql-sqlite-bun/dist/SqliteClient.js:100-113` (via
`packages/core/src/database/drizzle/sqlite-core/effect/select.ts:217` `_prepare` → `session.prepareQuery`).
`prepare(sql)` calls `db.query(sql)` on every `run`/`runValues`, so each step's queries recompile SQL;
`prepare` is **5.7% exclusive** and drizzle SQL string building adds **7.2% exclusive**.
- If a per-connection `sql → statement` map removes recompilation, `f ≈ 0.057` (prepare only; `values`
  and `all` are execution and stay) with `s ≈ 3` → `0.057 × (1 − 1/3)` ≈ **3.8%**. Drizzle build is a
  separate lever (statement-shape caching), so do not double-count it. Honest ceiling for the combined
  query-construction path (prepare + drizzle build ≈ 12.9%): removing half needs `s ≈ 2` → ≈ **6.5%**.
  Treat 3.8–6.5% as the range.

### 3. Memoize the permission wildcard match per tool policy
Location: `packages/core/src/util/wildcard.ts:4` `match`, called from
`packages/core/src/permission/policy.ts` (`isActionDenied`, `foldReachable`, `reachableEffects`).
`match` is **2.5% exclusive** and is re-evaluated for the same `(tool, pattern)` set on every tool call
in a turn (the fake turn issues two `glob` calls).
- `f ≈ 0.025`, `s ≈ 5` (a small memo of the last pattern set) → `0.025 × (1 − 1/5)` ≈ **2.0%**. Small,
  but cheap and local; only pursue after 1 and 2.

Honest note: Effect runtime (25.5%) and Schema AST (13.8%) together are ~39% of turn CPU. They are
*framework* cost, not a single call site; none of the three candidates directly touches most of that.
A real 8–10× aggregate cut will need fewer Effect fiber hops and less per-turn schema re-validation,
which is a larger design change than these three local fixes.

## Caveats
- Absolute CPU is the compiled binary; attributed shares are from the source server (minified binary has
  no readable frames). The two run the same workload; shares should be close but are not byte-identical.
- The fake provider emits 200 short deltas and 2 tool calls per turn — a *shape*, not a real model; a
  real turn with longer tool output will shift the sqlite/drizzle shares up.
- Single-window profiles (3415 / 4475 samples); treat shares as ±3–5 points. Per-turn CPU from two
  serial runs agrees within 3%.
- Event-loop delay was not obtainable; no number is invented for it.
