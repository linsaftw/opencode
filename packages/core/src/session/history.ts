import { and, asc, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm"
import { Message } from "@opencode/ai/effect"
import { Effect, Option, Schema } from "effect"
import { produce } from "immer"
import type { Event } from "@opencode/schema/event"
import type { Model } from "@opencode/schema/model"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { Database } from "../database/database.js"
import { DatabaseBatch } from "../database/batch.js"
import { Bus } from "../bus.js"
import { MessageDecodeError } from "./error.js"
import { SessionMessage } from "./message.js"
import { type Adapter, update } from "./message-updater.js"
import type { SessionSchema } from "./schema.js"
import { Instructions } from "../instructions/index.js"
import { InstructionState } from "./instruction-state.js"
import { SessionBlob } from "./blob.js"
import { SessionRecentText } from "./recent-text.js"
import { SessionMessageTable, SessionPartTable } from "./sql.js"
import { SessionStored } from "./stored.js"

type DatabaseService = Database.Interface["db"]

const decode = Schema.decodeUnknownEffect(SessionMessage.Info)
const decodeSync = Schema.decodeUnknownSync(SessionMessage.Info)
const decodeStoredUser = Schema.decodeUnknownEffect(SessionStored.User)
const decodeMedia = Schema.decodeUnknownEffect(SessionMessage.MediaInfo)
const decodePartSync = Schema.decodeUnknownSync(SessionMessage.AssistantContent)
export const encodePart = Schema.encodeSync(SessionMessage.AssistantContent)

/**
 * Which completed compactions bound a history read. Local summaries always do. Native
 * windows do for model-neutral readers (`latest`), never for the original transcript
 * (`local`), and only when the target model can replay them.
 */
export type Boundary = "latest" | "local" | Model.Ref

/** A completed provider compaction, which replays `native.messages` instead of a summary. */
export const isNativeCompaction = (
  message: SessionMessage.Info,
): message is SessionMessage.CompactionCompleted & { readonly native: { readonly messages: unknown } } =>
  message.type === "compaction" && message.status === "completed" && message.native?.messages !== undefined

/** A native compaction's window: canonical AI messages, stored as JSON. */
export const NativeWindow = Schema.toCodecJson(Schema.Array(Message))
const decodeNativeWindow = Schema.decodeUnknownOption(NativeWindow)
const decodesWindow = (messages: unknown) => Option.isSome(decodeNativeWindow(messages))

// Like other native data, a window only replays on the model that made it. One that no longer decodes, for example
// a malformed one from a compaction hook, is skipped the same way instead of failing the session.
const replayable = (message: SessionMessage.Info, boundary: Boundary) =>
  !isNativeCompaction(message) ||
  boundary === "latest" ||
  (boundary !== "local" &&
    message.model?.providerID === boundary.providerID &&
    message.model.id === boundary.id &&
    decodesWindow(message.native.messages))

const latestCompactionQuery = (db: DatabaseService, sessionID: SessionSchema.ID, boundary: Boundary, before?: number) =>
  db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "compaction"),
        sql`json_extract(${SessionMessageTable.data}, '$.status') = 'completed'`,
        before === undefined ? undefined : lt(SessionMessageTable.seq, before),
        boundary === "latest"
          ? undefined
          : or(
              // Rows written before v2.1 hold the window in `providerContext`.
              sql`coalesce(json_extract(${SessionMessageTable.data}, '$.native.messages'), json_extract(${SessionMessageTable.data}, '$.providerContext')) is null`,
              boundary === "local"
                ? undefined
                : and(
                    sql`json_extract(${SessionMessageTable.data}, '$.model.providerID') = ${boundary.providerID}`,
                    sql`json_extract(${SessionMessageTable.data}, '$.model.id') = ${boundary.id}`,
                  ),
            ),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)

const latestCompaction = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  before?: number,
) {
  return yield* latestCompactionQuery(db, sessionID, boundary, before).get().pipe(Effect.orDie)
})

/**
 * Puts each assistant row's `session_part` rows into its `data.content`, in ordinal order. Rows without parts keep
 * their inline content, so legacy rows read unchanged. A row an older build wrote inline content to after its parts
 * were split reads as the parts followed by that content, the order the projector moves them in. Runs before blob
 * hydration so media in parts restores too.
 */
export const withParts = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const assistantIDs = rows.flatMap((row) => (row.type === "assistant" ? [row.id] : []))
  if (assistantIDs.length === 0) return rows
  const partsByMessage = new Map<SessionMessage.ID, Array<(typeof SessionPartTable.$inferSelect)["data"]>>()
  for (const ids of DatabaseBatch.batches(assistantIDs, 1)) {
    const partRows = yield* db
      .select()
      .from(SessionPartTable)
      .where(inArray(SessionPartTable.message_id, ids))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .all()
      .pipe(Effect.orDie)
    for (const part of partRows) {
      const list = partsByMessage.get(part.message_id)
      if (list) list.push(part.data)
      else partsByMessage.set(part.message_id, [part.data])
    }
  }
  if (partsByMessage.size === 0) return rows
  return rows.map((row) => {
    const parts = partsByMessage.get(row.id)
    if (!parts) return row
    const inline = "content" in row.data ? row.data.content : undefined
    return { ...row, data: { ...row.data, content: Array.isArray(inline) ? [...parts, ...inline] : parts } }
  })
})

/**
 * Raw `session_part.data` text for each assistant message, ordered by ordinal. Read as stored text so a cache hit can be
 * validated against the same bytes without parsing, matching {@link withParts} for rows that miss.
 */
const partDataByMessage = Effect.fnUntraced(function* (
  db: DatabaseService,
  messageIDs: ReadonlyArray<SessionMessage.ID>,
) {
  const parts = new Map<SessionMessage.ID, string[]>()
  if (messageIDs.length === 0) return parts
  for (const ids of DatabaseBatch.batches(messageIDs, 1)) {
    const rows = yield* db
      .select({ message_id: SessionPartTable.message_id, data: sql<string>`${SessionPartTable.data}` })
      .from(SessionPartTable)
      .where(inArray(SessionPartTable.message_id, ids))
      .orderBy(asc(SessionPartTable.message_id), asc(SessionPartTable.ordinal))
      .all()
      .pipe(Effect.orDie)
    for (const row of rows) {
      const list = parts.get(row.message_id)
      if (list) list.push(row.data)
      else parts.set(row.message_id, [row.data])
    }
  }
  return parts
})

// Every stored message row decodes through here, so rows written in older shapes are upgraded in one place.
const rowInput = (row: typeof SessionMessageTable.$inferSelect) => ({
  ...SessionLegacy.message(row.type, row.data),
  id: row.id,
  type: row.type,
})

export const decodePartRowSync = (row: typeof SessionPartTable.$inferSelect) =>
  decodePartSync(SessionLegacy.part({ ...row.data, type: row.type }))

export const decodeMessageRowSync = (row: typeof SessionMessageTable.$inferSelect) => decodeSync(rowInput(row))

const decodeError = (row: typeof SessionMessageTable.$inferSelect) => () =>
  new MessageDecodeError({
    sessionID: row.session_id,
    messageID: row.id,
  })

export const decodeMessageRow = (row: typeof SessionMessageTable.$inferSelect) =>
  decode(rowInput(row)).pipe(Effect.mapError(decodeError(row)))

/** Decodes a row without its blobs, so user files may stay refs. Only for readers that never use file bytes. */
const decodeStoredRow = (
  row: typeof SessionMessageTable.$inferSelect,
): Effect.Effect<SessionMessage.Info | SessionStored.User, MessageDecodeError> =>
  row.type === "user" ? decodeStoredUser(rowInput(row)).pipe(Effect.mapError(decodeError(row))) : decodeMessageRow(row)

/**
 * Decoded messages memoized by row identity and content. A long conversation is read repeatedly
 * (recent window, by id, after each append), and the row's serialized shape is enough to know the
 * decode is identical. Bounded so a session cannot retain an unbounded transcript here.
 */
const decodedMessageRows = new WeakMap<object, Map<string, SessionMessage.Info>>()
const decodedMessageRowsLimit = 1024

const decodeRowCached = Effect.fnUntraced(function* (
  db: DatabaseService,
  row: typeof SessionMessageTable.$inferSelect,
) {
  // Rows carrying media refs depend on blob bytes and are never cached. Plain user rows are
  // written once; a content-keyed entry only avoids re-running schema decode.
  if ("files" in row.data || "content" in row.data) return yield* decodeMessageRow(row)
  const key = `${row.id}\u0000${row.type}\u0000${JSON.stringify(row.data)}`
  const cache = decodedMessageRows.get(db) ?? new Map<string, SessionMessage.Info>()
  decodedMessageRows.set(db, cache)
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }
  const message = yield* decodeMessageRow(row)
  cache.set(key, message)
  if (cache.size > decodedMessageRowsLimit) {
    const oldest = cache.keys().next()
    if (!oldest.done) cache.delete(oldest.value)
  }
  return message
})

/** Decodes rows after restoring media stored in `blob`. Reads that return media must use this. */
export const decodeMessageRows = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  return yield* Effect.forEach(
    yield* SessionBlob.hydrate(db, yield* withParts(db, rows)),
    (row) => decodeRowCached(db, row),
    { concurrency: 1 },
  )
})

/** {@link decodeMessageRows} for one row. */
export const loadMessageRow = Effect.fnUntraced(function* (
  db: DatabaseService,
  row: typeof SessionMessageTable.$inferSelect,
) {
  const [hydrated = row] = yield* SessionBlob.hydrate(db, yield* withParts(db, [row]))
  return yield* decodeMessageRow(hydrated)
})

/** Decodes rows for clients that fetch media themselves, so files stored in `blob` stay `media:` refs. */
export const decodeMessageRowsWithRefs = Effect.fnUntraced(function* (
  db: DatabaseService,
  rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
) {
  const kept = yield* SessionBlob.keepRefs(db, yield* withParts(db, rows))
  return yield* Effect.forEach(
    kept.rows,
    (row) =>
      decodeMedia(rowInput(row)).pipe(
        Effect.mapError(decodeError(row)),
        Effect.map((message) =>
          message.type === "user" && message.files
            ? { ...message, files: SessionBlob.describe(message.files, kept.meta) }
            : message,
        ),
      ),
    { concurrency: 1 },
  )
})

type DecodedEntry = { readonly seq: number; readonly message: SessionMessage.Info }
type DecodedRow = { readonly key: string; readonly entry: DecodedEntry }
/** One `session_message` row as schema order `[id, session_id, type, seq, data, compaction]`, read without drizzle's object mapping. */
type HistoryRow = readonly [
  SessionMessage.ID,
  SessionSchema.ID,
  SessionMessage.Type,
  number,
  string,
  number | null,
]

/**
 * Decoded rows per Database and Session, keyed by message ID and validated by the row's serialized type and data.
 * Rows are updated in place (projector), so a match requires identical content; a match implies an
 * identical decode. Each read replaces its Session's map, so rows outside the read window are dropped.
 * The outer WeakMap keys by database object, so identical Session IDs in two databases never share decodes.
 * Only the most recently read Sessions of each database are retained.
 */
const decodedRows = new WeakMap<object, Map<SessionSchema.ID, Map<string, DecodedRow>>>()
const decodedSessionLimit = 32

const rememberDecodedRows = (db: object, sessionID: SessionSchema.ID, next: Map<string, DecodedRow>) => {
  const sessions = decodedRows.get(db) ?? new Map<SessionSchema.ID, Map<string, DecodedRow>>()
  decodedRows.set(db, sessions)
  sessions.delete(sessionID)
  sessions.set(sessionID, next)
  if (sessions.size <= decodedSessionLimit) return
  const oldest = sessions.keys().next()
  if (!oldest.done) sessions.delete(oldest.value)
}

/**
 * Authoritative per-Session change gate. `event_sequence.seq` advances on every durable Session event and every
 * projector write happens inside one of those commits, so it is the per-Session revision. `total_changes()` catches
 * same-connection writes that bypass the bus (raw SQL, migrations), and `data_version` catches another connection or
 * external process committing to the file. A matching gate proves the Session window is byte-identical to the last
 * full read, so the refreshed entries can be returned without touching message or part rows.
 */
type RevisionGate = { readonly seq: number | null; readonly changes: number; readonly dataVersion: number }

const readRevisionGate = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const row = yield* db
    .get<{ seq: number | null; changes: number; dataVersion: number }>(
      sql`SELECT (SELECT seq FROM event_sequence WHERE aggregate_id = ${sessionID}) AS seq, total_changes() AS changes, (SELECT data_version FROM pragma_data_version) AS dataVersion`,
    )
    .pipe(Effect.orDie)
  return { seq: row?.seq ?? null, changes: row?.changes ?? 0, dataVersion: row?.dataVersion ?? 0 } satisfies RevisionGate
})

const sameGate = (a: RevisionGate, b: RevisionGate) =>
  a.seq === b.seq && a.changes === b.changes && a.dataVersion === b.dataVersion

const variantOf = (boundary: Boundary, before?: number) =>
  `${typeof boundary === "string" ? boundary : `${boundary.providerID}::${boundary.id}`}\u0000${before ?? ""}`

type CachedHistory = {
  readonly gate: RevisionGate
  readonly entries: ReadonlyArray<DecodedEntry>
  readonly bytes: number
}

/**
 * Final filtered entries per Database and Session variant, so an unchanged warm read returns them without reading a
 * single message or part row. Byte-bounded LRU across Sessions and boundaries: a large-tool-output Session cannot pin
 * unbounded memory. Only full successful reads populate it; a changed gate or eviction forces the authoritative read.
 */
const historyCache = new WeakMap<
  object,
  { sessions: Map<SessionSchema.ID, Map<string, CachedHistory>>; bytes: number }
>()
const historyByteBudget = 32 * 1024 * 1024

/** Evicts whole Sessions oldest-first until the byte budget holds; `rememberHistory` keeps the count capped separately. */
const trimHistoryBytes = (store: { sessions: Map<SessionSchema.ID, Map<string, CachedHistory>>; bytes: number }) => {
  while (store.bytes > historyByteBudget) {
    const oldest = store.sessions.keys().next()
    if (oldest.done) return
    for (const cached of store.sessions.get(oldest.value)!.values()) store.bytes -= cached.bytes
    store.sessions.delete(oldest.value)
  }
}

const rememberHistory = (
  db: object,
  sessionID: SessionSchema.ID,
  variant: string,
  gate: RevisionGate,
  entries: ReadonlyArray<DecodedEntry>,
  bytes: number,
) => {
  const store = historyCache.get(db) ?? { sessions: new Map(), bytes: 0 }
  historyCache.set(db, store)
  const variants = store.sessions.get(sessionID) ?? new Map<string, CachedHistory>()
  store.sessions.delete(sessionID)
  store.sessions.set(sessionID, variants)
  const previous = variants.get(variant)
  if (previous) store.bytes -= previous.bytes
  variants.delete(variant)
  variants.set(variant, { gate, entries, bytes })
  store.bytes += bytes
  trimHistoryBytes(store)
  while (store.sessions.size > decodedSessionLimit) {
    const oldest = store.sessions.keys().next()
    if (oldest.done) return
    for (const cached of store.sessions.get(oldest.value)!.values()) store.bytes -= cached.bytes
    store.sessions.delete(oldest.value)
  }
}

const lookupHistory = (
  db: object,
  sessionID: SessionSchema.ID,
  variant: string,
  gate: RevisionGate,
): ReadonlyArray<DecodedEntry> | undefined => {
  const store = historyCache.get(db)
  const variants = store?.sessions.get(sessionID)
  const cached = variants?.get(variant)
  if (!store || !variants || !cached || !sameGate(cached.gate, gate)) return undefined
  // Touch for LRU: move the Session and this variant to the most-recently-used end.
  store.sessions.delete(sessionID)
  store.sessions.set(sessionID, variants)
  variants.delete(variant)
  variants.set(variant, cached)
  return cached.entries
}

const messageEntries = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
  before?: number,
): Effect.fn.Return<
  ReadonlyArray<{ readonly seq: number; readonly message: SessionMessage.Info }>,
  MessageDecodeError
> {
  // A gate that matches the last full read proves nothing changed: return the immutable array without touching
  // message or part rows. Falls through to the authoritative read on any change (append, in-place patch, external
  // write, rollback, compaction, revert, fork, deletion) rather than risk a stale transcript.
  const variant = variantOf(boundary, before)
  const gate = yield* readRevisionGate(db, sessionID)
  const cached = lookupHistory(db, sessionID, variant, gate)
  if (cached) return cached
  // The latest compaction is resolved inside the same statement: rows start at it, and `compaction` carries its seq
  // (null when there is none). A compaction row is itself in the result, so `rows[0]` is non-empty iff one exists.
  const latest = latestCompactionQuery(db, sessionID, boundary, before)
  // `data` is read as stored text so a cache hit compares bytes instead of re-parsing and re-serializing the row.
  // Raw tuples skip drizzle's per-row object mapping: on a full read of a long session every row is compared by
  // key, and only the misses (usually the newest few) need an object to hydrate and decode.
  const rows = (yield* db
    .select({
      id: SessionMessageTable.id,
      session_id: SessionMessageTable.session_id,
      type: SessionMessageTable.type,
      seq: SessionMessageTable.seq,
      data: sql<string>`${SessionMessageTable.data}`,
      compaction: sql<number | null>`(${latest})`,
    })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        gte(SessionMessageTable.seq, sql<number>`coalesce((${latest}), 0)`),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .values()
    .pipe(Effect.orDie)) as unknown as ReadonlyArray<HistoryRow>
  const compaction = rows[0]?.[5] ?? undefined
  // Parts are read as stored text too; assistant rows are the only ones with them (see `withParts`).
  const partsByMessage = yield* partDataByMessage(
    db,
    rows.flatMap((row) => (row[2] === "assistant" ? [row[0]] : [])),
  )
  const previous = decodedRows.get(db)?.get(sessionID)
  const next = new Map<string, DecodedRow>()
  const decoded: Array<DecodedEntry | undefined> = new Array(rows.length)
  const misses: Array<{
    readonly index: number
    readonly key: string
    readonly row: typeof SessionMessageTable.$inferSelect
  }> = []
  // Retained size is the stored text this read materialized; the decoded entries keep roughly that much alive.
  let retainedBytes = 0
  let hits = 0
  for (const [index, row] of rows.entries()) {
    const id = row[0]
    const type = row[2]
    const seq = row[3]
    const stored = row[4]
    const parts = partsByMessage.get(id)
    retainedBytes += stored.length + (parts ? parts.reduce((total, part) => total + part.length, 0) : 0) + 64
    // A row's stored text plus its part text is the whole content its decode depends on: blob bytes are immutable and
    // keyed by hash, so a matching key means an identical cached decode, and only misses are parsed and hydrated.
    const key =
      parts && parts.length > 0
        ? `${type}\u0000${seq}\u0000${stored}\u0000${parts.join("\u0000")}`
        : `${type}\u0000${seq}\u0000${stored}`
    const hit = previous?.get(id)
    if (hit?.key === key) {
      next.set(id, hit)
      decoded[index] = hit.entry
      hits++
      continue
    }
    const data = JSON.parse(stored) as Record<string, unknown>
    if (type === "assistant" && parts && parts.length > 0) {
      const inline = "content" in data ? data.content : undefined
      const parsedParts = parts.map((part) => JSON.parse(part))
      data.content = Array.isArray(inline) ? [...parsedParts, ...inline] : parsedParts
    }
    misses.push({
      index,
      key,
      row: { id, session_id: row[1], type, seq, data } as unknown as typeof SessionMessageTable.$inferSelect,
    })
  }
  // Every row hit and the previous map holds exactly those rows, so it is rebuilt identically: keep it (touching its
  // LRU position) instead of allocating and repopulating an equivalent copy on each read.
  const sameRows = previous !== undefined && hits === rows.length && previous.size === rows.length
  if (misses.length > 0) {
    const hydrated = yield* SessionBlob.hydrate(
      db,
      misses.map((miss) => miss.row),
    )
    for (const [offset, row] of hydrated.entries()) {
      const { index, key } = misses[offset]!
      const entry = { seq: row.seq, message: yield* decodeMessageRow(row) }
      next.set(row.id, { key, entry })
      decoded[index] = entry
    }
  }
  rememberDecodedRows(db, sessionID, sameRows ? previous : next)
  // Every row is either a hit or a decoded miss, so the array is dense.
  const complete = decoded as ReadonlyArray<DecodedEntry>
  // A window that cannot replay leaves nothing to start from, so read from the compaction before it.
  const start = complete[0]
  if (compaction && start && !replayable(start.message, boundary))
    return yield* messageEntries(db, sessionID, boundary, compaction)
  const entries = compaction ? yield* withRecentText(db, sessionID, complete) : complete
  // Re-expansion may cross a native checkpoint whose completion already advanced the instruction
  // epoch: the baseline supersedes the chronological updates before it. Forks seed their baseline
  // at sequence 0 but retain parent sequences, so the copied checkpoint still retires them.
  const native = entries.findLast((entry) => isNativeCompaction(entry.message))
  // The instruction baseline covers every update before its epoch. A committed revert that removes an
  // update clears the state, so the next baseline is rendered fresh and covers every surviving update.
  const epoch = (yield* InstructionState.epochStart(db, sessionID)) ?? Number.POSITIVE_INFINITY
  // Skipped native checkpoints are not textual summaries. Their original transcript remains available.
  const final = entries.filter(
    (entry) =>
      !(entry.message.type === "system" && native && entry.seq < native.seq) &&
      !(entry.message.type === "system" && entry.message.metadata?.notice === "instructions" && entry.seq < epoch) &&
      replayable(entry.message, boundary),
  )
  rememberHistory(db, sessionID, variant, gate, final, retainedBytes)
  return final
})

/**
 * A summary compaction references its kept messages by `metadata.keepID` instead of storing them, so
 * history rebuilds their text from the messages between that one and the compaction, in memory only (see
 * `SessionRecentText.kept`). Compactions written before the reference have none and keep the text they stored.
 */
const withRecentText = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  entries: ReadonlyArray<{ readonly seq: number; readonly message: SessionMessage.Info }>,
) {
  const first = entries[0]
  const compaction = first?.message
  if (compaction?.type !== "compaction" || compaction.status !== "completed") return entries
  const keepID = compaction.metadata?.keepID
  if (!Schema.is(SessionMessage.ID)(keepID)) return entries
  const start = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.id, keepID)))
    .get()
    .pipe(Effect.orDie)
  if (!start) return entries
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        gte(SessionMessageTable.seq, start.seq),
        lt(SessionMessageTable.seq, first.seq),
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  // The recent text names attachments by mime and name only, so their bytes are never read.
  const kept = yield* Effect.forEach(yield* withParts(db, rows), decodeStoredRow, { concurrency: 1 })
  const recent = kept.map(SessionRecentText.messageToText).filter(Boolean).join("\n\n")
  return [{ ...first, message: { ...compaction, metadata: { ...compaction.metadata, recent } } }, ...entries.slice(1)]
})

/**
 * Read-your-writes overlay for the session write buffer. A reader racing a buffered flush
 * sees the same streamed content it would after the flush: text and reasoning deltas are
 * folded onto the last matching part of their assistant message. Durable ended events
 * replace these parts once committed, so the overlay only has to cover the gap.
 */
export const overlayBufferedDeltas = <M extends SessionMessage.Info | SessionMessage.MediaInfo>(
  messages: ReadonlyArray<M>,
  buffered: ReadonlyArray<Event.Payload>,
): ReadonlyArray<M> => {
  if (buffered.length === 0) return messages
  const pending = new Map<SessionMessage.ID, { text: string; reasoning: string }>()
  for (const event of buffered) {
    if (event.type === SessionEvent.Text.Delta.type) {
      const data = event.data as Event.Payload<typeof SessionEvent.Text.Delta>["data"]
      const entry = pending.get(data.assistantMessageID) ?? { text: "", reasoning: "" }
      entry.text += data.delta
      pending.set(data.assistantMessageID, entry)
    } else if (event.type === SessionEvent.Reasoning.Delta.type) {
      const data = event.data as Event.Payload<typeof SessionEvent.Reasoning.Delta>["data"]
      const entry = pending.get(data.assistantMessageID) ?? { text: "", reasoning: "" }
      entry.reasoning += data.delta
      pending.set(data.assistantMessageID, entry)
    }
  }
  if (pending.size === 0) return messages
  return messages.map((message) => {
    if (message.type !== "assistant") return message
    const delta = pending.get(message.id)
    if (!delta) return message
    const withText = appendToLastPart(message.content, "text", delta.text)
    return { ...message, content: appendToLastPart(withText, "reasoning", delta.reasoning) } as M
  })
}

const appendToLastPart = (
  content: ReadonlyArray<SessionMessage.AssistantContent>,
  type: "text" | "reasoning",
  text: string,
): ReadonlyArray<SessionMessage.AssistantContent> => {
  if (!text) return content
  let index = -1
  for (let cursor = content.length - 1; cursor >= 0; cursor--)
    if (content[cursor].type === type) {
      index = cursor
      break
    }
  if (index === -1) return content
  return content.map((part, cursor) => {
    if (cursor !== index) return part
    if (part.type === "text" && type === "text") return { ...part, text: part.text + text }
    if (part.type === "reasoning" && type === "reasoning") return { ...part, text: part.text + text }
    return part
  })
}

/** Durable assistant events that the projector folds into message rows. */
const bufferedMessageEvents = new Set<string>([
  SessionEvent.Step.Started.type,
  SessionEvent.Step.FirstToken.type,
  SessionEvent.Step.Streamed.type,
  SessionEvent.Step.Ended.type,
  SessionEvent.Step.Failed.type,
  SessionEvent.Text.Started.type,
  SessionEvent.Text.Ended.type,
  SessionEvent.Reasoning.Started.type,
  SessionEvent.Reasoning.Ended.type,
  SessionEvent.Tool.Input.Started.type,
  SessionEvent.Tool.Input.Ended.type,
  SessionEvent.Tool.Called.type,
  SessionEvent.Tool.Success.type,
  SessionEvent.Tool.Failed.type,
])

/** Writes buffered events onto an in-memory message set using the projector's own fold rules. */
const overlayAdapter = (byID: Map<SessionMessage.ID, SessionMessage.Info>): Adapter => {
  const assistant = (id: SessionMessage.ID) => {
    const message = byID.get(id)
    return message?.type === "assistant" ? message : undefined
  }
  return {
    getAgent: () => Effect.succeed(undefined),
    getModel: () => Effect.succeed(undefined),
    getLocation: () => Effect.succeed(undefined),
    getCurrentAssistant: () =>
      Effect.sync(() => {
        for (const message of Array.from(byID.values()).reverse())
          if (message.type === "assistant" && message.time.completed === undefined) return message
        return undefined
      }),
    getAssistant: (id) => Effect.sync(() => assistant(id)),
    getShell: () => Effect.succeed(undefined),
    getCompaction: () => Effect.succeed(undefined),
    updateAssistant: (message) =>
      Effect.sync(() => {
        byID.set(message.id, message)
      }),
    appendAssistantPart: (id, part) =>
      Effect.sync(() => {
        const message = assistant(id)
        if (message) byID.set(id, { ...message, content: [...message.content, part] })
      }),
    updateAssistantPart: (id, match, recipe) =>
      Effect.sync(() => {
        const message = assistant(id)
        if (!message) return
        const index = message.content.findLastIndex(
          (part) =>
            part.type === match.type &&
            (match.callID === undefined || (part.type === "tool" && part.id === match.callID)),
        )
        if (index < 0) return
        byID.set(id, {
          ...message,
          content: message.content.map((part, cursor) =>
            cursor === index ? produce(part, recipe as unknown as (draft: typeof part) => void) : part,
          ),
        })
      }),
    replaceAssistantParts: (id, parts) =>
      Effect.sync(() => {
        const message = assistant(id)
        if (message) byID.set(id, { ...message, content: [...parts] })
      }),
    updateShell: () => Effect.void,
    updateCompaction: () => Effect.void,
    appendMessage: (message) =>
      Effect.sync(() => {
        byID.set(message.id, message)
      }),
  }
}

/**
 * Read-your-writes overlay for durable message events still sitting in the write buffer.
 * Replays them in append order through the same fold rules as the projector, followed by
 * ephemeral deltas, so history/store reads see a step before its batch reaches SQLite.
 * Projectors never read this overlay; it only decorates decoded rows.
 */
export const overlayBuffered = (
  messages: ReadonlyArray<SessionMessage.Info>,
  buffered: ReadonlyArray<Event.Payload>,
): Effect.Effect<ReadonlyArray<SessionMessage.Info>> => {
  if (buffered.length === 0) return Effect.succeed(messages)
  return Effect.gen(function* () {
    const byID = new Map<SessionMessage.ID, SessionMessage.Info>(messages.map((message) => [message.id, message]))
    const adapter = overlayAdapter(byID)
    for (const event of buffered) {
      if (event.type === SessionEvent.Text.Delta.type || event.type === SessionEvent.Reasoning.Delta.type) {
        const data = event.data as { assistantMessageID: SessionMessage.ID; delta: string }
        const message = byID.get(data.assistantMessageID)
        if (message?.type !== "assistant") continue
        const type = event.type === SessionEvent.Text.Delta.type ? "text" : "reasoning"
        byID.set(message.id, { ...message, content: appendToLastPart(message.content, type, data.delta) })
        continue
      }
      if (!bufferedMessageEvents.has(event.type)) continue
      yield* update(adapter, event as SessionEvent.DurableEvent)
    }
    return Array.from(byID.values())
  })
}

/**
 * Read-through barrier: if durable events for the Session are still buffered, flush them
 * before reading rows, so history/store readers see exactly the state a later flush
 * produces. Ephemeral fragments stay buffered and are overlaid by readers that need them.
 */
const flushBufferedDurable = (sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const bus = Option.getOrUndefined(yield* Effect.serviceOption(Bus.Service))
    if (bus?.buffer.pendingDurable(sessionID)) yield* bus.buffer.barrier(sessionID)
  })

export const load = Effect.fn("SessionHistory.load")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: Boundary,
) {
  yield* flushBufferedDurable(sessionID)
  return (yield* messageEntries(db, sessionID, boundary)).map((entry) => entry.message)
})

export const entriesForRunner = Effect.fn("SessionHistory.entriesForRunner")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  boundary: Boundary,
) {
  yield* flushBufferedDurable(sessionID)
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const messages = yield* messageEntries(db, sessionID, boundary)
        return {
          initial: yield* InstructionState.initial(db, sessionID, instructions),
          entries: messages,
        }
      }),
    )
    .pipe(Effect.orDie)
})

export const preview = Effect.fn("SessionHistory.preview")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  boundary: Boundary,
) {
  const observed = yield* Instructions.read(instructions)
  yield* flushBufferedDurable(sessionID)
  return yield* db
    .transaction(() =>
      Effect.gen(function* () {
        const messages = yield* messageEntries(db, sessionID, boundary)
        // An active assistant may contain an unresolved tool call, so only preview the settled prefix.
        const unsettled = messages.findIndex(
          (entry) => entry.message.type === "assistant" && entry.message.time.completed === undefined,
        )
        const settled = unsettled === -1 ? messages : messages.slice(0, unsettled)
        const assembled = yield* InstructionState.preview(db, sessionID, instructions, observed)
        return {
          initial: assembled.initial,
          messages: settled.map((entry) => entry.message),
          instructionUpdate: assembled.update,
        }
      }),
    )
    .pipe(Effect.catch((error) => (error instanceof Instructions.InitializationBlocked ? error : Effect.die(error))))
})

/**
 * The synthetic messages `load(db, sessionID, "latest")` would return, read without the rest of the transcript. Under
 * that boundary every row from the latest completed compaction on is kept, and synthetic rows carry no media.
 */
export const synthetics = Effect.fn("SessionHistory.synthetics")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  yield* flushBufferedDurable(sessionID)
  const compaction = yield* latestCompaction(db, sessionID, "latest")
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "synthetic"),
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* Effect.forEach(rows, decodeMessageRow, { concurrency: 1 })
})

/**
 * The unfinished assistant messages `load(db, sessionID, "latest")` would return, read without the rest of the
 * transcript. Only these can hold a tool call that is still streaming or running.
 */
export const incompleteAssistants = Effect.fn("SessionHistory.incompleteAssistants")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  yield* flushBufferedDurable(sessionID)
  const compaction = yield* latestCompaction(db, sessionID, "latest")
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        eq(SessionMessageTable.type, "assistant"),
        sql`json_extract(${SessionMessageTable.data}, '$.time.completed') is null`,
        compaction ? gte(SessionMessageTable.seq, compaction.seq) : undefined,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  return yield* decodeMessageRows(db, rows)
})

/** The id and text of the session's first user message. */
export const firstUserMessage = Effect.fn("SessionHistory.firstUserMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const row = yield* db
    .select({
      id: SessionMessageTable.id,
      text: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.text')`,
    })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, "user")))
    .orderBy(asc(SessionMessageTable.seq))
    .get()
    .pipe(Effect.orDie)
  return row && Schema.is(Schema.String)(row.text) ? { id: row.id, text: row.text } : undefined
})

export * as SessionHistory from "./history.js"
