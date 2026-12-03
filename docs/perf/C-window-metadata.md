## Summary

I traced the around/window paging path end to end: the wire contract lives in `packages/protocol/src/groups/message.ts` (`SessionMessagesQuery`, `MessagesCursor`, `SessionMessagesResponse`), the handler in `packages/server/src/handlers/message.ts`, and the SQL windows in `packages/core/src/session/store.ts` (`messageRows`). The decisive fact for the brief is that **the wire carries no ordering key at all** — `SessionMessage.Info`'s `Base` is only `{ id, metadata?, time }` (`packages/schema/src/session-message.ts:31-35`), `seq` exists only as the `session_message.seq` column (`packages/core/src/session/sql.ts:99`, unique index at `:104`) and is discarded after decode, and the list cursors are base64 of `{id, order, direction}`, which a client cannot order in memory. I also confirmed two concrete gaps in the current API: `cursor.previous`/`cursor.next` are emitted unconditionally on any non-empty page, so their presence is not evidence of more data; and the `around` branch ignores the `type` filter and `limit`. The doc below is the full deliverable; I did not write it to disk because this session's role rule is read-only.

## Relevant Files

- `packages/protocol/src/groups/message.ts` — `SessionMessagesQuery` (`:23-75`, `around` `:38-43`, `before`/`after` `:44-53`), `MessagesCursor` (`:119-122`), `SessionMediaMessagesResponse` (`:124-128`), `MessageGroup` + endpoint (`:133-157`).
- `packages/protocol/src/groups/session.ts:790-800` — `session.message.get` (by-id read, also no seq).
- `packages/protocol/src/api.ts:175` — group registration; `packages/protocol/src/errors.ts:165-173`, `:220` — `MessageNotFoundError`, `InvalidCursorError`.
- `packages/server/src/handlers/message.ts` — cursor codec (`:14-29`), handler (`:31-86`), input assembly (`:47-59`), `page()` (`:60-70`), media/plain responses (`:77-82`).
- `packages/server/src/handlers/session.ts:629-649` — by-id handler.
- `packages/core/src/session/store.ts` — `MessagesInput` (`:46-79`), `messageRows` (`:158-227`), `capBytes` (`:229-249`), `messages`/`messagesWithRefs` (`:307-326`).
- `packages/core/src/session.ts:152-167` — `Session.Service.messages`/`messagesWithRefs` façade.
- `packages/core/src/session/sql.ts:90-109` — `session_message` table, `seq`, indexes.
- `packages/schema/src/session-message.ts:31-35`, `:311-352` — `Base`, `Info`, `MediaInfo`.
- `packages/client/src/solid/data.ts` — page size (`:95-98`), store (`:132-148`), `apart`/`before` (`:235-249`), `anchored` (`:444-451`), `sync` (`:2141-2218`), `more`/`loading`/`loadMore` (`:2220-2294`).
- `packages/client/src/promise/generated/types.ts:3104-3107`, `:4262-4287`; `packages/client/src/effect/api/api.ts:1461-1489`; `packages/client/src/effect/generated/client.ts:951-969`; `packages/client/script/generate.ts:59-70`; `packages/client/package.json:32-33`.
- `packages/tui/src/routes/session/index.tsx:447-469`, `:861-910`, `:1046-1170`, `:1188-1196`; `history.ts:1-58`; `rows.ts:34-47`; `dialog-timeline.tsx:16-32`.
- `packages/app/src/session/commands/dialog-jump-to-message.tsx:107-149`; `jump-to-message-machine.ts`.
- `docs/perf/LOG.md:329`, `:331-332` — around landed; both range-model attempts rejected.

## Findings

- [severity: high] No ordering key on the wire (`packages/schema/src/session-message.ts:31-35`; `packages/core/src/session/history.ts:160-164`) — `rowInput()` copies `id`/`type` from the row but drops `row.seq`, so a client cannot key ranges, detect gaps, or order pages except by array position. This is the blocker recorded at `docs/perf/LOG.md:332`.
- [severity: high] Cursor presence is not existence (`packages/server/src/handlers/message.ts:60-70`) — `previous`/`next` are encoded whenever the page is non-empty, so `more()` (`packages/client/src/solid/data.ts:2220-2225`) stays `true` through the last real page and only clears after one extra round trip returns `[]` (`store.ts:208`).
- [severity: high] `around` ignores `type` and `limit` (`packages/core/src/session/store.ts:166-193`) — the filter is applied only on the cursor path (`:221`); `maxBytes` still trims (`:315`), so a filtered around page cannot exist and a trimmed page's trailing edge is not the true window edge.
- [severity: medium] The `+1` peek is data, not a peek (`store.ts:177-184`) — `head` is fetched with `limit(before + 1)` and spread whole, so `hasBefore` cannot be derived without a second row or an existence query.
- [severity: medium] Cursors are opaque per-row tokens, not orderable (`packages/server/src/handlers/message.ts:22-29`) — base64url JSON of `{id, order, direction}`; nothing a range store can sort.
- [severity: medium] The route is stable but the group is annotated experimental (`packages/protocol/src/groups/message.ts:152-156`) — `/api/session/:sessionID/message` is not under `/api/experimental/`, so fields must stay optional regardless.
- [severity: medium] Every consumer renders one flat transcript — `packages/app/src/session/timeline/controller.tsx:161`, `model.ts:67-79`, `packages/tui/src/routes/session/rows.ts:63-79`, `packages/session-ui/src/timeline/projection.ts:128-130`; a mid-history gap is unrepresentable without gap-aware projection in all three.
- [severity: low] TUI "first message" walks all history (`packages/tui/src/routes/session/index.tsx:1093-1156`) — `loadMore(all: true)` loops `while (next)` (`data.ts:2258-2271`), unbounded on a large session.

## Proposed doc content (`docs/perf/C-window-metadata.md`)

```markdown
# C. Message-page window metadata

Read-only design note. Context: `263736f5bb` added the around-window API in core;
`docs/perf/LOG.md:331-332` records that the newest-200 jump picker and the client
range model were reverted because the wire has no message sequence.

## 1. Where the endpoints are

Protocol (wire contract):
- `packages/protocol/src/groups/message.ts:23` `SessionMessagesQuery` — `limit` (`:24-28`,
  1..200), `order` (`:29-31`), `cursor` (`:32-37`), `around` (`:38-43`), `before`/`after`
  (`:44-53`, 0..100, default 20), `summary` (`:54-64`), `maxBytes` (`:65-70`), `type` (`:71-74`).
- `packages/protocol/src/groups/message.ts:119` `MessagesCursor` = `{ previous?, next? }`.
- `packages/protocol/src/groups/message.ts:133` `MessageGroup`; endpoint
  `session.messages` at `:135` on `GET /api/session/:sessionID/message`, success
  `{ data, cursor }` at `:138-141`, errors at `:142`.
- `packages/protocol/src/groups/message.ts:124-128` `SessionMediaMessagesResponse` — the
  same body for `x-opencode-capabilities: experimental-media-uri`.
- `packages/protocol/src/groups/session.ts:790-800` `session.message.get` — by-id read
  used by the jump/reveal paths, also seq-less.

Server:
- `packages/server/src/handlers/message.ts:31` `MessageHandler` (`server.message` group).
- `:12` `DefaultMessagesLimit = 50`; `:14-29` cursor codec (`{id, order, direction}` base64url).
- `:38-41` rejects `cursor` + `order` and `cursor` + `around`; `:46-52` resolves order and
  cursor; `:53-56` builds `around`; `:60-70` `page()` encodes cursors from the first and
  last row unconditionally; `:77-82` dispatches media vs plain and calls `page()`.

Core:
- `packages/core/src/session/store.ts:46-79` `MessagesInput` (`around.before/after`
  documented at `:55-67`).
- `:165-193` the around branch: anchor seq lookup (`:167-173`, `MessageNotFoundError` on a
  vanished anchor), `head` = `lte(seq)` desc `limit(before + 1)` (`:177-184`), `tail` =
  `gt(seq)` asc `limit(after)` (`:185-192`), returned chronologically (`:193`).
- `:195-227` the cursor branch (keyset on `seq`, `type` filter at `:221`).
- `:229-249` `capBytes`; `:307-326` `messages` / `messagesWithRefs`.
- Storage: `packages/core/src/session/sql.ts:99` `seq: integer().notNull()` with
  `session_message_session_seq_idx` unique on `(session_id, seq)` at `:104`.
- Decode drops it: `packages/core/src/session/history.ts:160-164` (`rowInput` omits `seq`);
  `packages/schema/src/session-message.ts:31-35` `Base` is `{ id, metadata?, time }`.

## 2. Proposal: additive window metadata

Two tiers. Tier 1 is the whole unblock and touches no message shape.

### Tier 1 (recommended first): window flags + boundary cursors

Add to both list responses a `window` struct; keep `cursor` byte-identical.

```
window: {
  hasBefore: boolean   // another message exists before the window under the same `type` filter
  hasAfter: boolean    // another message exists after the window under the same `type` filter
  first?: string        // cursor of the row before the window's first row (page backwards)
  last?: string         // cursor of the row after the window's last row (page forwards)
}
```

`hasBefore`/`hasAfter` come from two index-covered probes against
`session_message_session_seq_idx`, with the same `type` predicate the page used:

```sql
SELECT EXISTS(SELECT 1 FROM session_message
              WHERE session_id = ? AND seq < ? [AND type = ?]) AS before
SELECT EXISTS(SELECT 1 FROM session_message
              WHERE session_id = ? AND seq > ? [AND type = ?]) AS after
```

Cost: two covering-index probes per page. Where the around branch already knows the
answers cheaply, prefer row counts: fetch `head` with `limit(before + 2)` and drop the
extra row to learn `hasBefore`; fetch `tail` with `limit(after + 1)` for `hasAfter`.

Compatibility: `window` is optional in the schema; old servers omit it, old clients
ignore it. `cursor` semantics do not change, so an in-flight cursor from a previous
server version still decodes.

Also fix, in the same change: apply `type` and `limit` on the around branch
(`store.ts:166-193`) so `hasBefore`/`hasAfter` and `data` describe the same filter.

### Tier 2 (needed for a real range store): an ordering key

Add an optional `seq` that the **list endpoint only** populates, plus
`window.firstSeq` / `window.lastSeq`:

- `packages/schema/src/session-message.ts:31` — add `seq: optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))`
  to `Base`. Optional keeps every existing consumer decoding.
- `packages/core/src/session/history.ts:160-164` — carry `seq: row.seq` in `rowInput`.
- Do **not** populate it on events, import/export (`schemas/src/session-transfer.ts:9-10`)
  or by-id reads; a list-only enrichment avoids touching replay payloads and transfer
  round trips. Document it as list-only in the field description.

Why seq rather than only cursors: a range store needs a comparable key. `seq` is unique
per session (`sql.ts:104`), monotonic in write order, and already the keyset column.
Contiguity must be defined as *"no unloaded seq between the loaded endpoints that the
server says exists"*, not `seq + 1`: compaction, revert and delete all leave legal gaps.

### Types to change

| File | Change |
| --- | --- |
| `packages/protocol/src/groups/message.ts:119-122` | add `MessagesWindow`; reference it from both responses |
| `packages/protocol/src/groups/message.ts:124-128` | `SessionMediaMessagesResponse` gains `window` |
| `packages/protocol/src/groups/message.ts:138-141` | `SessionMessagesResponse` gains `window` |
| `packages/protocol/src/groups/message.ts:23-75` | no new query params for tier 1 |
| `packages/schema/src/session-message.ts:31-35` | tier 2 only: optional `seq` |
| `packages/core/src/session/store.ts:46-79`, `:84-86` | add `MessagesPage = { messages, hasBefore, hasAfter, firstSeq?, lastSeq? }`; add `messagesPage` / `messagesPageWithRefs`, keep `messages` delegating |
| `packages/core/src/session/store.ts:166-193` | honour `type` and `limit`; compute edge existence |
| `packages/core/src/session/history.ts:160-164` | tier 2 only: pass `seq` through decode |
| `packages/core/src/session.ts:152-167` | expose the page methods on the façade |
| `packages/server/src/handlers/message.ts:60-70`, `:77-82` | build `window` from the core page for media and plain responses |
| `packages/client` generated (`promise/generated/types.ts:3104-3107`, `promise/generated/client.ts` ~`:2192`, `effect/api/api.ts:1485-1488`, `effect/generated/client.ts:951-969`) | regenerated, never hand-edited |

## 3. How consumers would use it

Client range store (`packages/client/src/solid/data.ts`):
- Replace `more()` (`:2220-2225`) with the page's `window.hasBefore` for the same session
  and `type`. This removes the extra empty page at the end of history that the current
  `messageCursor !== undefined` test produces, and makes "more" true/false without a probe.
- `loadMore` (`:2226-2294`) currently keeps a single `messageCursor` string. With seq,
  keep `ranges: { from: number; to: number }[]` plus `tailPinned: boolean` in `Store`
  (`:132-148`), keyed by the same `initialMessageLimit`/`messagePageLimit` constants
  (`:95-98`). Merge a fetched page by seq interval union; a range that does not adjoin an
  existing range is a separate entry and must not be spliced into the flat array.
- `apart()` / `before()` (`:235-249`) are id-equality adjacency checks. With seq they
  become interval comparisons; keep the id check as the fallback when `window`/`seq` are
  absent (old server).
- Pinned live tail: `sync` (`:2141-2218`) always re-reads the newest `desc` page and keeps
  it resident. Keep that as an unconditional `tail` range that retention never evicts;
  the `anchored` set (`:444-451`) protects older pages only. Never let a range eviction
  drop the tail or `outbox`/admitted rows (`:2195-2201`).
- Jump/reveal: add `loadAround(sessionID, messageID, before, after)` that calls
  `message.list({ around, before, after })` and installs the resulting range; `reveal`
  then becomes one request plus at most one fill request instead of `loadMore` loops.

TUI (`packages/tui`):
- `createHistoryPrepend` (`history.ts:1-58`) gates on `input.more(sessionID)`
  (`:22`). With `window.hasBefore` this is exact; `completeGroupBoundary`
  (`rows.ts:34-47`) can stop on `hasBefore === false` without fetching an empty page.
- `scrollToMessage` (`index.tsx:879-901`) pages backwards one page per iteration via
  `prependHistory` (`:896-898`). A jumplist entry should carry the target's seq (from
  `DialogTimeline`, `dialog-timeline.tsx:16-32`, which today lists only loaded messages)
  and use one around fetch centred on it.
- `session.first` (`index.tsx:1093-1156`) currently `loadMore({ all: true })` over the
  whole session. Replace with an `order: "asc"` first window (`hasAfter` tells it more
  exists) or an around fetch on the earliest known seq.
- `DialogTimeline` should merge the `around` window into its option list, so older prompts
  become reachable without paging every page (the rejected change's defect, `LOG.md:331`).

App jump dialog (`packages/app/src/session/commands/dialog-jump-to-message.tsx`):
`loadHistory` (`:107-134`) pages the entire user history at 200 rows/request; `reveal`
(`:136-149`) pages the timeline back until the target is loaded. Both become one around
window at the picker's cursor plus `hasBefore`/`hasAfter` to drive lazy paging in either
direction. The state machine (`jump-to-message-machine.ts`) needs no new phase, only the
page metadata in its `history.loaded` payload.

### Explicit gaps

1. No seq anywhere on the wire today, so gaps and ranges are not keyable (tier 2).
2. Cursors are not orderable client-side; they can only be compared for equality and
   followed.
3. `cursor.previous`/`next` describe position, not existence.
4. Every renderer assumes one contiguous array (`controller.tsx:161`, `model.ts:67`,
   `rows.ts:63`, `projection.ts:128`); a gap-aware projection must land in app,
   session-ui and tui before the range store can hold a mid-history gap.
5. The store's never-skips invariants (`data.ts:2144-2165`, `2198-2201`) must be restated
   in seq terms, not weakened.
6. `around` currently ignores `type`/`limit`; metadata would be wrong until fixed.

## 4. Regeneration and risks

Regenerate from `packages/client` (`package.json:32`):

```
bun run generate          # bun run script/generate.ts
bun run check:generated   # generate + git diff --exit-code on the three generated trees
```

`script/generate.ts:59-70` compiles `ClientApi` twice (promise and effect) and writes
`src/promise/generated`, `src/effect/generated` and `src/effect/api`. `packages/client`
runtime may import schema and protocol only; it must never import core or server, so the
`window` type must be declared in protocol, not inferred from core.

Risks:
1. `hasBefore`/`hasAfter` computed without the `type` filter would mislead the client
   into paging forever or stopping early.
2. `maxBytes` trims after the read (`store.ts:229-249`), so existence must be computed on
   the returned page edges, not the fetched rows.
3. Revert/compaction/delete move the tail; flags are per-response and must not be cached
   across `session.message` events.
4. Tier 2 `seq` on `Base` would leak into event payloads, import/export and replay
   equality checks if populated outside the list endpoint.
5. A cursor format change would strand in-flight cursors; keep `{id, order, direction}`
   decoding and add fields only.
6. The route is stable public surface even though the group is annotated experimental
   (`message.ts:152-156`); every added field must be optional.
7. Two extra probes per page: index-covered, but measure on a 100k-message fixture; reuse
   row counts on the around branch instead of extra queries where possible.
8. Tests to extend: `packages/server/test/message.test.ts:107-134` (around window and 404),
   the client keepers in `packages/client/test/solid-data.test.ts` ("reading the newest page
   again keeps the loaded history"), `packages/tui` history/rows tests, and
   `jump-to-message-machine.test.ts`.

## Go / no-go

**GO** on tier 1 (optional `window` flags + boundary cursors, plus the `type`/`limit` fix
in the around branch): it is purely additive, requires no message-shape or event change,
and removes the inference that broke the picker.

**GO** on tier 2 (`seq` on list responses only) once tier 1 is in and the seq is confined to
the list path.

**NO-GO** on shipping a mid-history gap in the client or TUI before a gap-aware transcript
projection exists across app, session-ui and tui — that is the same conclusion recorded at
`docs/perf/LOG.md:332`, and it is not solvable inside `packages/client` alone.
```

## Recommendation

Land the additive `window` metadata first (protocol struct, core `MessagesPage`, one handler change, regenerate), because it fixes the concrete defects — false `more()`, the extra empty page, and the picker's inability to say "there is more history" — with no message-shape or event churn. Keep `seq` as a separate, list-only follow-up; it is the only thing that makes a true range store possible, but it must not leak into event payloads, import/export or replay equality. Treat the gap-aware transcript projection as its own workstream across app, session-ui and tui, and do not attempt the client range store before it. Trade-off: two small index probes per page versus the current zero-cost (but incorrect) cursor inference; and an optional wire field that older clients ignore versus the alternative of a new v2 endpoint, which would fragment the client wire for a metadata-only gain.

## Brief contract

- **MET** — (1) exact file:line for the around/page endpoints in protocol and server/core: `packages/protocol/src/groups/message.ts:135` (endpoint), `:23-75` (query), `packages/server/src/handlers/message.ts:31-86` (handler, `page()` at `:60-70`), `packages/core/src/session/store.ts:165-193` (window SQL), `packages/core/src/session.ts:152-167` (façade). Read directly.
- **MET** — (2) concrete proposal with every type to change is in the proposed doc's §2 table.
- **MET** — (3) client range-store and TUI reveal/jump usage, explicit gaps and pinned tail are in §3, citing `data.ts:2220-2294`, `:2141-2218`, `history.ts:22`, `index.tsx:896-899`, `:1093-1156`, `dialog-timeline.tsx:16-32`.
- **MET** — (4) regeneration step and risk list in §4, citing `packages/client/package.json:32-33` and `script/generate.ts:59-70`.
- **MET** — go/no-go reported above.
- **UNMET** — `docs/perf/C-window-metadata.md` was not created, and nothing was committed. Blocker: this session's role rule is "read-only. … make no edits", which outranks the brief's write step. The full doc body is provided above for the orchestrator to persist.
- **MET** — no file was edited, created or deleted.

Not done: writing the doc file, running `bun run generate`, and committing. No checks were run because the brief is research-only and the role is read-only.

Status: UNVERIFIED (research complete, deliverable file not written under the read-only rule)
none
