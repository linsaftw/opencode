# Provider availability projection: per-turn verification (2026-12-02)

Change under test: `5f34442447 perf(core): read provider availability without decoding credentials`.
Artefacts: `packages/cli/dist-perf/cli-linux-x64/bin/opencode` (before, built at `fd9fc76bd4`) and
`packages/cli/dist-after/cli-linux-x64/bin/opencode` (after `5f34442447`). Both are isolated `--single`
builds. Neither is installed and neither replaces any executable.

## Method

```bash
bash scripts/perf/binary-turn-cpu.sh <binary> 1 <work-dir> 100
```

The harness starts `scripts/perf/fake-openai-server.ts` as an OpenAI-compatible provider and boots
`opencode serve` against it in a fresh `HOME`/`XDG_*` tree with closed proxies. It warms up with 10
conversations, then reads the server's own `utime+stime` from `/proc/<pid>/stat` across 100 scripted
streamed conversations (200 deltas and two `glob` tool calls each). Only the server process is
measured; the driver runs in a separate process so client work is excluded.

Seven alternating before/after pairs, each pair back to back:

| pair | before per-turn ms | after per-turn ms |
|---|---|---|
| 1 | 26.5 | 21.5 |
| 2 | 36.7 | 35.4 |
| 3 | 33.6 | 25.7 |
| 4 | 28.4 | 28.0 |
| 5 | 29.2 | 27.0 |
| 6 | 29.6 | 29.4 |
| 7 | 29.7 | 26.8 |

Median **29.6 ms before, 27.0 ms after**, a **-8.8%** change in per-turn server CPU, with 5 of 7 pairs
improving. This is far below the 16.9% inclusive profile share, because that share counted a subtree
whose leaf work is partly unavoidable and because `Provider.snapshot` is only one of several callers
inside a turn. The scoped fixture measures the removed work directly: warm snapshot **0.15 ms versus
0.66 ms**, so ~0.55 ms is removed per warm call at 50 integrations with full OAuth credentials
(`packages/core/test/perf/scoped/provider-availability.test.ts`).

## Where per-turn CPU sits, and why this does not move the aggregate

The aggregate objective is an 8-10x cut in *runtime* CPU. Per-turn server CPU is now ~27 ms, so 100
turns cost ~2.7 s of server time. A single standalone invocation, however, costs **~2.3 s tree CPU**
(`docs/perf/PROFILE-2026-12-02-binary.md`) while its one turn costs only ~30 ms. **Fixed per-invocation
cost dominates by roughly 75:1.**

Split of one standalone invocation on the built binary (`/usr/bin/time` on the parent, 3 runs):

| run | parent user s | parent sys s | wall s | peak RSS MB |
|---|---|---|---|---|
| 1 | 1.82 | 0.22 | 0.96 | 288 |
| 2 | 2.01 | 0.26 | 1.08 | 294 |
| 3 | 1.57 | 0.21 | 0.83 | 298 |

A bare `--version` or `serve --help` costs **0.13 s user** — that is Bun's own runtime and module
resolution floor. So the useful target is the ~1.5-2.0 s between "process started" and "first turn
sent", not the per-turn path.

Cold-start CPU of `serve --stdio` with two config trees on the same binary:

| config | runs | user s | sys s | wall s | peak RSS MB |
|---|---|---|---|---|---|
| empty | 3 | 0.40, 0.40, 0.43 | 0.06, 0.06, 0.07 | 0.23, 0.23, 0.25 | ~162 |
| real (`~/.config/opencode`) | 3 | 0.50, 0.45, 0.45 | 0.07, 0.06, 0.07 | 0.30, 0.26, 0.26 | ~161 |

A real config adds ~0.05 s CPU and ~0.04 s wall to a `serve --stdio` boot: the MCP servers and plugins
in it are spawned asynchronously and do not block readiness. Combined with the 0.13 s floor, **a
ready server is ~0.5 s CPU**, and the remaining ~1.8 s of a standalone invocation is spent in the
standalone client path itself (session resolution, prompt admission, job polling, stream consumption).

## Consequence for prioritisation

Boot and readiness are much cheaper than the client half of a standalone run. The next measured
target is therefore `packages/cli/src/run/noninteractive.ts` and the standalone client path, not the
server. Logging I/O and schema bootstrap were both falsified earlier and must not be revisited.

## Reproduction note

`scripts/perf/binary-config-cpu.sh` copies a real config tree into an isolated `XDG_CONFIG_HOME`. It
reports `/usr/bin/time` rusage for the server, so the number covers only work done before the ready
line. Nothing in it touches the developer's own config directory: the copy is read-only input.
