# Aggregate CPU baseline, compiled binary (2026-12-02)

Base SHA: `d7fdd42b98` (dev). Artifact: isolated `--single` build at `packages/cli/dist-perf/cli-linux-x64/bin/opencode`.
Bun 1.4.5, Effect 4.1.0, OpenTUI 0.9.12. Machine: this workstation.
Every run uses isolated `HOME`/`XDG_*`, an empty config, closed proxies and a private port. No live
daemon is contacted and **no installed executable is replaced**; `dist-perf` is a benchmark artifact.

This supersedes the source-run numbers in `PROFILE-2026-12-02-aggregate.md`, which overstated cost
because a source run pays Bun's TypeScript transpile.

## Commands

```bash
bash scripts/perf/binary-boot-cpu.sh "$PWD/packages/cli/dist-perf/cli-linux-x64/bin/opencode" 3 fresh <dir>
bash scripts/perf/binary-run-cpu.sh  "$PWD/packages/cli/dist-perf/cli-linux-x64/bin/opencode" 3 <dir>
```

`binary-boot-cpu.sh` reads utime+stime from `/proc/<pid>/stat` at the stdio ready line.
`binary-run-cpu.sh` uses `/usr/bin/time` rusage for the waited-for tree (CLI parent plus serve child),
so short-lived children are counted rather than missed by `/proc` sampling.

## Results

| mode | runs | cpu | wall | peak RSS |
|---|---|---|---|---|
| serve boot | 3 | **0.49, 0.44, 0.47 s** | — | 166.5, 168.8, 166.5 MB |
| standalone turn, tree | 3 | user 2.05/2.02/2.17 s + sys 0.25/0.25/0.24 s | 1.04/1.04/1.10 s | ~292 MB |

## What this changes

Source-run measurements earlier in this campaign said boot was ~2.5 s and a turn ~5.8 s. The real
compiled figures are **~0.47 s boot** and **~2.3 s tree CPU per standby turn**. Boot is therefore
about **20%** of one short turn, not 43%, and absolute headroom is much smaller than the source number
implied. Any claim that logging I/O is "48% of boot" must be re-derived on the compiled artifact
before it is believed.

The turn also spends more CPU than wall time (2.3 s CPU in 1.04 s wall), so work is spread across
multiple threads or children rather than serialized on one.

Peak RSS for a trivial turn is ~290 MB, with boot alone at ~167 MB. That is the memory floor to hold
flat during long sessions.

## Still to establish

- Per-turn CPU with a real streamed conversation (multiple turns, tool calls, 100/1,000/10,000
  message sessions) rather than a single `reply OK`.
- Idle CPU and timer wakeups over 30-60 s with no client activity.
- Exclusive composition of the compiled turn, so the next optimization is chosen from measured
  shares instead of source-run shares.
