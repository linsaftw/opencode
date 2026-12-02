# Where a cold standalone invocation actually spends CPU (2026-12-02)

Base SHA: `df611f2114` (dev). Binary: `packages/cli/dist-after/cli-linux-x64/bin/opencode` (built at
`5f34442447`). Isolated `HOME`/`XDG_*`, closed proxies, private port, `--model none/none`. No live
daemon, no install.

## The split that matters

`opencode run --standalone ... "reply OK"` is **two processes**: the CLI parent and a `serve` child.
`/usr/bin/time` cannot separate parent from child: it reports rusage for the process **and every
waited-for child**, so both rows below measure the same tree. An earlier version of this document
read the two rows as independent and concluded the child was a minority. **That was wrong.** Sampling
`/proc/<pid>/stat` per pid gives the real split.

| measurement | user s | sys s | wall s |
|---|---|---|---|
| whole tree, `/usr/bin/time` (3 runs) | 1.80, 1.68, 1.84 | 0.24, 0.20, 0.21 | 0.98, 0.89, 0.95 |
| bare `--version` | 0.06, 0.06, 0.07 | 0.02, 0.02, 0.01 | 0.06 |

Per-pid `/proc/<pid>/stat` sampling of the same invocation, three runs, peak ticks:

| run | CLI parent CPU | serve child CPU |
|---|---|---|
| 1 | 0.19 s | 2.12 s |
| 2 | 0.15 s | 1.88 s |
| 3 | 0.21 s | 2.04 s |

**The serve child does ~92% of the CPU; the CLI parent does ~8%.** The parent's whole cost is barely
above the 0.06 s `--version` floor. The earlier conclusion in this document was the exact opposite of
this, and it was caused by reading `/usr/bin/time` as parent-only when it includes children.

Note the child figure (1.88-2.12 s) exceeds the `/usr/bin/time` tree total (1.68-1.84 s user+sys):
the parent also spawns short-lived helpers whose CPU lands in the child's window, and tick sampling
rounds up at 10 ms granularity. The ratio is the finding, not the third digit.

## Real config, and what in it costs

Copying the developer's real `~/.config/opencode` into an isolated `XDG_CONFIG_HOME`:

| config | tree user s | wall s | delta vs empty |
|---|---|---|---|
| empty | 1.80, 1.68, 1.84 | 0.98, 0.89, 0.95 | — |
| real | 3.35, 2.99, 3.15 | 1.54, 1.31, 2.31 | **~+1.35 s CPU** |
| real, `OPENCODE_DISABLE_MCP=1` | 2.14, 2.07, 1.73 | 1.25, 1.21, 1.03 | ~+0.3 s |
| real, every `mcp.*.enabled: false` | 2.06, 2.18, 1.75 | 1.22, 1.28, 1.03 | ~+0.3 s |
| `mcp` section only | 2.34, 2.36 | 0.95, 0.94 | ~+0.6 s |
| `plugin`/`plugins` only | 1.88, 1.77 | 1.10, 1.02 | ~+0.1 s |
| skills/agents/commands only | 1.61, 1.66 | 0.84, 0.84 | ~0 |

So **MCP server spawning is ~1.1 s of the 1.35 s** a real config adds, and it is on the critical path:
wall time drops with it, not just CPU. Three configured servers (`context-mode`, `gamebanana`,
`codex-image`) each cost ~0.4-0.6 s CPU when measured one at a time, and they are `node` processes
whose own CPU is counted inside the tree. Plugins add ~0.1 s; skills, agents and commands add
nothing measurable.

That cost is not a defect to remove: those processes are the user's configured tools, and skipping
them would disable features. It is a floor that scales with how many MCP servers a user configures,
and it belongs to the MCP 8/32-server scaling item rather than to the core runtime.

## Server side, for contrast

| mode | cpu s |
|---|---|
| `serve --stdio` ready, empty config | 0.40, 0.40, 0.43 |
| `serve --stdio` ready, real config | 0.50, 0.45, 0.45 |
| server CPU per streamed turn | 22-50 ms (17.9 ms at 200 turns) |

A ready server is ~0.5 s and a turn is ~20-30 ms. **Per-turn cost is not where the CPU goes.** One
hundred turns cost about 2.5 s of server time, which is the same order as a *single* cold start.

## Why this limits the 8-10x objective

For the common one-shot invocation the breakdown is roughly:

- 0.06 s Bun/CLI floor (measured: `--version`)
- **~1.8 s serve child boot** — plugin activation, models.dev catalog normalize, Schema decode
- ~0.13 s CLI parent (10-20 ms above the floor)
- ~1.1 s of that child boot is MCP server spawns when the user has three configured
- ~0.02 s of actual turn work

The only large, removable quantity is the serve child's boot, and it lives in `packages/server` and
`packages/core`, not in `packages/cli/src`. A profile of the child attributes it as: `models-dev`
normalize 376 ms (18%), Schema decode/parse 277 ms (13%), plugin runtime 114 ms, core/state 170 ms,
core/provider 97 ms. Client-side work is already at the floor and is not worth optimizing.

## Method caveat (learned the hard way in this campaign)

`bun --cpu-prof` cannot sample native frames. A long `timeDelta` on a JS node means the main thread
was not running JS, which is either native work **or** an idle wait on I/O; the two are
indistinguishable from the profile alone. In the standalone client profile, gap samples carried 86.9%
of the window and no sample was attributable to a repo frame. Do not read those as CPU.

`/usr/bin/time` has a second, worse trap: **it includes waited-for children**, so "parent CPU" and
"tree CPU" from it are the same number. Attribute per pid from `/proc/<pid>/stat` instead. This
document got the parent/child split backwards for exactly that reason and was corrected on
2026-12-02 after independent per-pid sampling.

