# Large tool-output cost (2026-12-02)

One assistant message whose completed tool part carries a text output of 1 KB, 1 MB and 50 MB.
Each scenario seeds a fresh in-memory SQLite database through the real projector and the real
`SessionHistory.load`; the write covers the `Tool.Input.Started`, `Tool.Called` and `Tool.Success`
projections of the part, and the read is the first load after seeding (full SQL, parse, decode and
hydrate path, no revision gate hit).

Probe: `packages/core/test/perf/scoped/session-large-output.test.ts`, run with
`bun test test/perf/scoped/session-large-output.test.ts` from `packages/core` (idle 12-core machine).

| output | write wall ms | write CPU ms | cold load wall ms | cold load CPU ms | `session_part.data` bytes |
|---|---|---|---|---|---|
| 1 KB | 10.4 | 18.4 | 4.1 | 4.6 | 1,228 |
| 1 MB | 9.1 | 15.1 | 3.3 | 7.1 | 1,048,780 |
| 50 MB | 219.6 | 253.5 | 26.1 | 43.0 | 52,429,004 |

Both paths are linear in output size above ~1 MB: the stored part is the JSON-encoded tool part, so
`session_part` holds roughly the output size plus ~200 bytes of envelope, and the cold load decodes
and re-encodes that string once. The 1 KB row costs a flat setup-dominated few milliseconds, which is
why its write time is not lower than the 1 MB case.

## Verdict (orchestrator)

Cost is linear and modest: 50 MB costs ~254 ms CPU to write and ~43 ms to load cold, 1 MB ~15 ms / ~7 ms. Tool text is
already capped well below these sizes by the read tools (`MAX_READ_BYTES` = 50 KB), so a 50 MB part needs an unbounded
producer. Externalizing text to blobs would add migration, fork/revert and export surface for a case this cheap.
Not justified yet. Revisit only if a bounded-page read (`maxBytes`) over a row with a giant part is shown to dominate;
that needs a row-level byte cap before hydration, not text externalization.
