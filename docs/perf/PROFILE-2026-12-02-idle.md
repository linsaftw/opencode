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
