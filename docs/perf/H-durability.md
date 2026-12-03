# H2 — session write-buffer durability proofs

Scope: `packages/core/src/session/write-buffer.ts` and its only caller surface in
`packages/core/src/bus.ts`. History, TUI, protocol and models-dev are out of scope.

## 1. Buffer paths

Accept / measure / wake — `packages/core/src/session/write-buffer.ts`

- `append` builds the payload and item: `write-buffer.ts:211-232`.
- Pressure check (session `forceSync`, per-session hard caps, global hard caps): `write-buffer.ts:234-239`.
- Over-ceiling drop when the caller supplies no `fallback`: `write-buffer.ts:240-244` (`dropped++`).
- Over-ceiling synchronous fallback: `write-buffer.ts:245-248` (`fallback(payload.id)`).
- Size measured once: `write-buffer.ts:250`, then push/account/wake: `write-buffer.ts:251-267`.
- Soft-limit `forced` counter: `write-buffer.ts:257-263`.

Flush / writer — `write-buffer.ts`

- `flushOnce` snapshots every session's items and calls `options.commit(batch)`: `write-buffer.ts:157-167`.
- Only after the commit returns does it splice, free bytes, decrement `durable`, and delete an empty
  session entry (guarded against a recreated state object): `write-buffer.ts:168-177`.
- Writer loop, one wake token per burst: `write-buffer.ts:182-198`.
- Commit failure retry (25 ms, same batch retained): `write-buffer.ts:187-196`.
- Shutdown drain (`flush`/finalizer): `write-buffer.ts:200-209`.

Barrier — `write-buffer.ts`

- No-op when nothing is pending: `write-buffer.ts:274`.
- Loop until `flushed >= target` under the writer permit, retrying a failed batch: `write-buffer.ts:279-285`.
- 5 s `timeoutOption`; on timeout the Session is marked `forceSync`: `write-buffer.ts:278-289`.
- `discard` (crash/`remove`): clears items, decrements globals, marks `flushed = appended`, drops the
  entry: `write-buffer.ts:314-325`.
- `snapshot` de-dupes by id for read overlays: `write-buffer.ts:292-304`; `pendingDurable`: `write-buffer.ts:312`.

Bus commit — `packages/core/src/bus.ts`

- `commitBatch`: payload build `bus.ts:619-633`, durable grouping `bus.ts:643-655`.
- One `IMMEDIATE` transaction per batch: `bus.ts:662-739`; duplicate-id detection inside the batch and
  against stored rows `bus.ts:677-698`; projector + local `commit` hook + row append `bus.ts:704-722`;
  sequence upsert `bus.ts:724-733`; rows inserted at the end `bus.ts:735-736`.
- Post-commit routing/notify happen after the transaction: `bus.ts:747-765`.
- `publishEvent` flushes buffered work for the same aggregate before a synchronous durable write:
  `bus.ts:529-552` (barrier at `bus.ts:533-537`).
- `publishDeferred` routes Session durables through the buffer with a `fallback` that publishes
  synchronously: `bus.ts:779-800`.
- `replay` and `remove` barrier before touching the aggregate: `bus.ts:931`, `bus.ts:958-965`.

Read-through barriers — `packages/core/src/session/history.ts:729-733`,
`packages/core/src/session/store.ts:155-156`.

## 2. Proof tests

All four live in `packages/core/test/session-write-buffer.test.ts`, run from `packages/core`.

1. **Pressure / oversize fallback ordering** —
   "hard pressure partitions every accepted event into exactly one buffered or fallback commit".
   A gated `commit` pins the writer, 2100 appends go through one Session, and each carries a
   synchronous `fallback`. Assertions: the first 2048 ids stay buffered, the rest take the
   fallback with the same id, the flush delivers one batch of 2048, and
   `buffered ∪ fallback` has 2100 distinct ids (nothing dropped, nothing committed twice).
2. **Barrier-timeout acknowledgement** —
   "a timed-out barrier acknowledges nothing, and a later flush commits each event once".
   TestClock advances past the 5 s barrier timeout while the writer is gated. The barrier
   returns without a commit (`batches` empty, `pending` still 1), the Session flips to
   `forceSync` so the next append falls back, and only the released flush commits the original
   batch once.
3. **Discard / recreate** —
   "keeps a recreated session entry when the old one is discarded during a commit" (existing)
   plus the file-backed
   "an accepted durable event is invisible before commit and survives discard then recreate".
   The latter uses a WAL file database (`Database.configured`) and asserts, through the
   read-only connection, that a deferred durable event is not visible before its batch commits,
   that `discard` drops it with no durable ack, and that republishing the same deterministic id
   lands exactly one row at seq 0.
4. **Retry / cancel / recovery** —
   "a transient commit failure is retried and does not fail a waiting barrier" (new, see §3).

`discard` is the crash/cancel path: `bus.remove` barriers, deletes the aggregate, then discards
(`bus.ts:954-968`), and `Bus.publish` of a synchronous durable event flushes the same aggregate
first (`bus.ts:529-537`) so a buffered event can never overtake it.

## 3. Defect proven

`write-buffer.ts:278-285` before the fix: `barrier` drove `flushExclusive` in a bare loop. A
transient `commit` failure re-raised out of `barrier`, and `barrier` is `Effect.orDie`
(`write-buffer.ts:290`), so a reader's read-through barrier (`history.ts:732`,
`store.ts:156`) died even though the writer fiber would have retried the same batch 25 ms later.

Fix: the barrier loop now inspects `Effect.exit(flushExclusive)` and sleeps 25 ms on failure,
keeping the batch buffered and the barrier waiting; the existing 5 s `timeoutOption` still caps
the wait and degrades the Session to `forceSync`. Proven by reverting the fix — the new test
fails with the commit error — and restoring it.

No other defect was proven: pressure partitioning, barrier-timeout acknowledgement, discard and
deterministic-id recovery all behaved as documented in §2.

## 4. Result

Tests added: 4 (`hard pressure...`, `a timed-out barrier...`, `a transient commit failure...`,
and the file-backed `an accepted durable event...`). Files changed:
`packages/core/src/session/write-buffer.ts`, `packages/core/test/session-write-buffer.test.ts`,
`docs/perf/H-durability.md`.

Verification from `packages/core`:

- `bun test test/session-write-buffer.test.ts -t "<each new name>"` — the four new tests pass on
  their own.
- `bun test test/session-write-buffer.test.ts` — 25 of 26 pass. The remaining failure is
  "store read-your-writes overlay > messages, context and message see buffered deltas before the
  flush" and comes from a concurrent, half-applied `packages/core/src/session/store.ts`
  `messagesPage` refactor by another worker (`messageRows` now returns `{ rows, hasBefore,
  hasAfter }` while `messages` still passes it to `SessionHistory.withParts`). Not in this
  task's files.
- `bun typecheck` — 1 pre-existing error in `src/models-dev.ts:1055` (`tPopulate` unused), another
  worker's file; no error in the touched files.
- Reverting the `barrier` retry fix makes `a transient commit failure...` fail with the commit
  error (checked once, then restored).

PASS.
