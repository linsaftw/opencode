# Where a cold standalone invocation actually spends CPU (2026-12-02)

Base SHA: `df611f2114` (dev). Binary: `packages/cli/dist-after/cli-linux-x64/bin/opencode` (built at
`5f34442447`). Isolated `HOME`/`XDG_*`, closed proxies, private port, `--model none/none`. No live
daemon, no install.

## The split that matters

`opencode run --standalone ... "reply OK"` is **two processes**: the CLI parent and a `serve` child.
`/usr/bin/time` on the parent alone versus the whole tree:

| measurement | user s | sys s | wall s |
|---|---|---|---|
| whole tree (3 runs) | 1.80, 1.68, 1.84 | 0.24, 0.20, 0.21 | 0.98, 0.89, 0.95 |
| parent alone (3 runs) | 1.82, 2.01, 1.57 | 0.22, 0.26, 0.21 | 0.96, 1.08, 0.83 |
| bare `--version` | 0.06, 0.06, 0.07 | 0.02, 0.02, 0.01 | 0.06 |

The parent is essentially the whole tree: **the serve child is a minority**, because `--standalone`
pipes the turn through an in-process client and the child is mostly idle. A `--version` costs 0.06 s,
so Bun runtime plus module resolution cannot explain 1.8 s.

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

- 0.06 s Bun/CLI floor
- ~1.3 s client half (session resolution, admission, polling, stream consumption)
- ~0.5 s server boot (0.47 s measured)
- ~1.1 s MCP server spawns when the user has three configured
- ~0.02 s of actual turn work

The only large, removable quantity is the ~1.3 s client half, and that is what the standalone-client
worker is profiling. Everything else is either a fixed runtime floor, an intentionally asynchronous
boot the user already paid for, or the cost of the user's own external tools.

## Method caveat (learned the hard way in this campaign)

`bun --cpu-prof` cannot sample native frames. A long `timeDelta` on a JS node means the main thread
was not running JS, which is either native work **or** an idle wait on I/O; the two are
indistinguishable from the profile alone. In the standalone client profile, gap samples carried 86.9%
of the window and no sample was attributable to a repo frame. Do not read those as CPU. Pair any
profile claim with `/usr/bin/time` rusage, which cannot lie about CPU.
