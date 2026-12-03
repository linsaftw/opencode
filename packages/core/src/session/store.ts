export * as SessionStore from "./store.js"

import { and, asc, desc, eq, gt, isNotNull, isNull, lt, lte, notInArray, or, sql, type SQL } from "drizzle-orm"
import { Context, Effect, Layer, Schema } from "effect"
import { Project } from "@opencode/schema/project"
import { Workspace } from "@opencode/schema/workspace"
import { AbsolutePath, PositiveInt, RelativePath } from "@opencode/schema/schema"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { SessionHistory } from "./history.js"
import { MessageDecodeError, MessageNotFoundError } from "./error.js"
import { SessionMessage } from "./message.js"
import { Session } from "@opencode/schema/session"
import { SessionMessageTable, SessionTable } from "./sql.js"
import { SessionInbox } from "./inbox.js"
import { columns, fromRow } from "./info.js"
import { LiveToolMetadata } from "./runner/live-tool-metadata.js"

const ListInputBase = {
  workspaceID: Workspace.ID.pipe(Schema.optional),
  search: Schema.String.pipe(Schema.optional),
  limit: PositiveInt.pipe(Schema.optional),
  order: Schema.Literals(["asc", "desc"]).pipe(Schema.optional),
  parentID: Schema.NullOr(Session.ID).pipe(Schema.optional),
  archived: Schema.Boolean.pipe(Schema.optional),
  anchor: Session.ListAnchor.pipe(Schema.optional),
}

const ListDirectoryInput = Schema.Struct({
  ...ListInputBase,
  directory: AbsolutePath,
})

const ListProjectInput = Schema.Struct({
  ...ListInputBase,
  project: Project.ID,
  subpath: RelativePath.pipe(Schema.optional),
})

const ListAllInput = Schema.Struct(ListInputBase)

export const ListInput = Schema.Union([ListDirectoryInput, ListProjectInput, ListAllInput])
export type ListInput = typeof ListInput.Type

export type MessagesInput = {
  sessionID: Session.ID
  limit?: number
  order?: "asc" | "desc"
  type?: SessionMessage.Type
  cursor?: {
    id: SessionMessage.ID
    direction: "previous" | "next"
  }
  /**
   * Bounded window centred on an existing message id, returning at most
   * `before + after + 1` rows in chronological order. Never scans from the
   * start of the session. A missing anchor fails with `MessageNotFoundError`
   * instead of an empty page, so a direct jump to a deleted message is explicit.
   */
  around?: {
    id: SessionMessage.ID
    /** Rows before the anchor. Defaults to 20. */
    before?: number
    /** Rows after the anchor. Defaults to 20. */
    after?: number
  }
  /**
   * Skip `session_part` rows and blob hydration so a page never loads large
   * assistant part text or media. The message envelope is unchanged.
   */
  summary?: boolean
  /**
   * Trim the returned page from its far end until the serialized JSON fits this
   * many bytes, always keeping at least one message. Keeps one oversized tool
   * result from blowing the transport; use the full path for exact retrieval.
   */
  maxBytes?: number
}

/** One page of a session's transcript plus whether adjacent messages exist under the page's `type` filter. */
export type MessagesPage<Message> = {
  readonly messages: Message[]
  readonly hasBefore: boolean
  readonly hasAfter: boolean
}

export interface Interface {
  readonly get: (sessionID: Session.ID) => Effect.Effect<Session.Info | undefined>
  readonly list: (input?: ListInput) => Effect.Effect<Session.Info[]>
  readonly messages: (
    input: MessagesInput,
  ) => Effect.Effect<SessionMessage.Info[], MessageDecodeError | MessageNotFoundError>
  /** {@link Interface.messages} with window edges for clients that page without a full transcript. */
  readonly messagesPage: (
    input: MessagesInput,
  ) => Effect.Effect<MessagesPage<SessionMessage.Info>, MessageDecodeError | MessageNotFoundError>
  readonly context: (sessionID: Session.ID) => Effect.Effect<SessionMessage.Info[], MessageDecodeError>
  /**
   * The newest completed, error-free assistant message above the sequence
   * bound. Reads newest-first in pages so a long run of incomplete steps does
   * not decode the whole history.
   */
  readonly lastAssistantAfter: (input: {
    readonly sessionID: Session.ID
    readonly afterSeq?: number
  }) => Effect.Effect<SessionMessage.Assistant | undefined, MessageDecodeError>
  readonly message: (
    messageID: SessionMessage.ID,
  ) => Effect.Effect<{ readonly sessionID: Session.ID; readonly message: SessionMessage.Info } | undefined>
  /** {@link Interface.messages} for clients that fetch media themselves: files stored in `blob` stay `media:` refs. */
  readonly messagesWithRefs: (
    input: MessagesInput,
  ) => Effect.Effect<SessionMessage.MediaInfo[], MessageDecodeError | MessageNotFoundError>
  /** {@link Interface.messagesPage} for clients that fetch media themselves. */
  readonly messagesPageWithRefs: (
    input: MessagesInput,
  ) => Effect.Effect<MessagesPage<SessionMessage.MediaInfo>, MessageDecodeError | MessageNotFoundError>
  /** {@link Interface.message} for clients that fetch media themselves. */
  readonly messageWithRefs: (
    messageID: SessionMessage.ID,
  ) => Effect.Effect<{ readonly sessionID: Session.ID; readonly message: SessionMessage.MediaInfo } | undefined>
  /**
   * Sessions holding an execution claim, including directly driven children.
   */
  readonly listSuspended: () => Effect.Effect<ReadonlyArray<Session.ID>>
  /**
   * Records the execution claim: the durable write-ahead intent that a turn is
   * (or was) in flight. Set when execution starts; a claim that survives to the
   * next boot marks a turn that never completed — its process crashed or shut
   * down mid-turn.
   */
  readonly claim: (sessionID: Session.ID) => Effect.Effect<void>
  /** Releases the claim and resets resume accounting. Terminal events call this on commit. The notice marker is kept. */
  readonly release: (sessionID: Session.ID, wakeThroughSeq?: number) => Effect.Effect<void>
  /**
   * Release abandoned claims when the child's parent was deleted.
   */
  readonly releaseOrphanedChildClaims: () => Effect.Effect<void>
  /**
   * Durably counts one more resume of an orphaned claim, returning the new
   * total and the claim generation it counted — or undefined when the Session
   * no longer exists.
   */
  readonly countResume: (
    sessionID: Session.ID,
  ) => Effect.Effect<{ readonly attempts: number; readonly claim: number | null } | undefined>
  /**
   * Claims the continuation notice for a stopped run's claim generation,
   * returning true for the caller that must publish it and false when that
   * generation was already noticed. The marker outlives {@link release} so a
   * run whose counter resets is never continued twice.
   */
  readonly markResumeNotice: (sessionID: Session.ID, claim: number) => Effect.Effect<boolean>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionStore") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const { db, read } = yield* Database.Service
    // Reads fold buffered stream fragments before they reach the bus, so a reader racing
    // the buffer sees the content it would after the flush. Durable rows stay authoritative.
    const bus = yield* Bus.Service
    const withBuffered = <M extends SessionMessage.Info | SessionMessage.MediaInfo>(
      sessionID: Session.ID,
      messages: M[],
    ) => SessionHistory.overlayBufferedDeltas(messages, bus.buffer.snapshot(sessionID)) as M[]
    const flushDurable = (sessionID: Session.ID) =>
      bus.buffer.pendingDurable(sessionID) ? bus.buffer.barrier(sessionID) : Effect.void

    const typeFilter = (type: SessionMessage.Type | undefined) =>
      type === undefined ? undefined : eq(SessionMessageTable.type, type)

    /** Covering-index probe for another row below or above `seq` under the page's `type` filter. */
    const edgeExists = (input: MessagesInput, seq: number, side: "before" | "after") => {
      const probe = sql`SELECT EXISTS(SELECT 1 FROM session_message WHERE session_id = ${input.sessionID} AND seq ${
        side === "before" ? sql`<` : sql`>`
      } ${seq}${input.type === undefined ? sql`` : sql` AND type = ${input.type}`}) AS present`
      return read.get<{ present: number }>(probe).pipe(
        Effect.orDie,
        Effect.map((row) => Boolean(row?.present)),
      )
    }

    /**
     * One page of a session's message rows plus whether neighbours exist under the same
     * `type` filter.
     * - Cursor paging keeps the requested `order` within the page and probes the edges
     *   with covering-index `EXISTS` lookups.
     * - `around` returns `before + 1 + after` rows in chronological order from
     *   a keyset window anchored at the target row's seq; it never scans earlier
     *   history and effectfully fails if the anchor no longer exists. Both edges come
     *   from the extra rows the two bounded scans already read.
     */
    const messageRows = Effect.fnUntraced(function* (input: MessagesInput) {
      if (input.around) {
        const anchor = yield* read
          .select({ seq: SessionMessageTable.seq })
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.around.id)))
          .get()
          .pipe(Effect.orDie)
        if (!anchor) return yield* new MessageNotFoundError({ sessionID: input.sessionID, messageID: input.around.id })
        const before = input.around.before ?? 20
        const after = input.around.after ?? 20
        // Two bounded keyset scans meet at the anchor; neither walks from seq 0. Each reads
        // one row beyond what it returns so the window edge is known without another query.
        const head = yield* read
          .select()
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, input.sessionID),
              lte(SessionMessageTable.seq, anchor.seq),
              typeFilter(input.type),
            ),
          )
          .orderBy(desc(SessionMessageTable.seq))
          .limit(before + 2)
          .all()
          .pipe(Effect.orDie)
        const tail = yield* read
          .select()
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, input.sessionID),
              gt(SessionMessageTable.seq, anchor.seq),
              typeFilter(input.type),
            ),
          )
          .orderBy(asc(SessionMessageTable.seq))
          .limit(after + 1)
          .all()
          .pipe(Effect.orDie)
        const keptHead = head.slice(0, before + 1)
        const keptTail = tail.slice(0, after)
        const all = [...keptHead.toReversed(), ...keptTail]
        // `limit` caps the page from its trailing end, the same end `maxBytes` trims, so the
        // before edge is unchanged but the after edge must be probed on the returned rows.
        const rows = input.limit === undefined ? all : all.slice(0, input.limit)
        return {
          rows,
          hasBefore: head.length > before + 1,
          hasAfter:
            rows.length < all.length ? yield* edgeExists(input, rows.at(-1)!.seq, "after") : tail.length > after,
        }
      }
      const direction = input.cursor?.direction ?? "next"
      const requestedOrder = input.order ?? "desc"
      const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
      const anchor = input.cursor
        ? yield* read
            .select({ seq: SessionMessageTable.seq })
            .from(SessionMessageTable)
            .where(
              and(eq(SessionMessageTable.session_id, input.sessionID), eq(SessionMessageTable.id, input.cursor.id)),
            )
            .get()
            .pipe(Effect.orDie)
        : undefined
      if (input.cursor && !anchor) return { rows: [], hasBefore: false, hasAfter: false }
      const boundary = anchor
        ? order === "asc"
          ? gt(SessionMessageTable.seq, anchor.seq)
          : lt(SessionMessageTable.seq, anchor.seq)
        : undefined
      const query = read
        .select()
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, input.sessionID), boundary, typeFilter(input.type)))
        .orderBy(order === "asc" ? asc(SessionMessageTable.seq) : desc(SessionMessageTable.seq))
      const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(Effect.orDie)
      const page = direction === "previous" ? rows.toReversed() : rows
      // No rows in this direction, so there is no window to describe: an empty session and a
      // cursor past either end both report no neighbours.
      if (page.length === 0) return { rows: page, hasBefore: false, hasAfter: false }
      // Edges are the page's seq range, independent of `order` and `direction`.
      const seqs = page.map((row) => row.seq)
      return {
        rows: page,
        hasBefore: yield* edgeExists(input, Math.min(...seqs), "before"),
        hasAfter: yield* edgeExists(input, Math.max(...seqs), "after"),
      }
    })

    /**
     * Caps a decoded page to `maxBytes` of serialized JSON by dropping messages
     * from the trailing end, always keeping one. The client can fetch the rest
     * by cursor; exact retrieval uses the full path.
     */
    const capBytes = <M extends SessionMessage.Info | SessionMessage.MediaInfo>(
      messages: M[],
      maxBytes: number | undefined,
    ) => {
      if (maxBytes === undefined) return messages
      let total = 0
      const kept: M[] = []
      for (const message of messages) {
        const size = Buffer.byteLength(JSON.stringify(message))
        if (kept.length > 0 && total + size > maxBytes) break
        total += size
        kept.push(message)
      }
      if (kept.length === messages.length) return messages
      return kept
    }

    const messageRow = (messageID: SessionMessage.ID) =>
      read.select().from(SessionMessageTable).where(eq(SessionMessageTable.id, messageID)).get().pipe(Effect.orDie)

    const decodePage = <M extends SessionMessage.Info | SessionMessage.MediaInfo>(
      input: MessagesInput,
      rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>,
      edges: { hasBefore: boolean; hasAfter: boolean },
      decode: (rows: ReadonlyArray<typeof SessionMessageTable.$inferSelect>) => Effect.Effect<M[], MessageDecodeError>,
    ): Effect.Effect<MessagesPage<M>, MessageDecodeError> =>
      Effect.gen(function* () {
        // Summary reads skip part rows and blob hydration so a page never loads large
        // assistant text or media; the envelope is decoded exactly as the full path does.
        const messages = (
          input.summary
            ? yield* Effect.forEach(rows, (row) => SessionHistory.decodeMessageRow(row), { concurrency: 1 })
            : yield* decode(rows)
        ) as M[]
        const capped = capBytes(withBuffered(input.sessionID, messages), input.maxBytes)
        return {
          messages: LiveToolMetadata.overlayAll(capped) as M[],
          hasBefore: edges.hasBefore,
          // Trimming drops rows from the trailing end, so the last kept row is no longer the window edge.
          hasAfter: edges.hasAfter || capped.length < messages.length,
        }
      })

    const messagePage = (input: MessagesInput) =>
      Effect.gen(function* () {
        yield* flushDurable(input.sessionID)
        const { rows, hasBefore, hasAfter } = yield* messageRows(input)
        return yield* decodePage(input, rows, { hasBefore, hasAfter }, (rows) =>
          SessionHistory.decodeMessageRows(read, rows),
        )
      })

    const messagePageWithRefs = (input: MessagesInput) =>
      Effect.gen(function* () {
        yield* flushDurable(input.sessionID)
        const { rows, hasBefore, hasAfter } = yield* messageRows(input)
        return yield* decodePage(input, rows, { hasBefore, hasAfter }, (rows) =>
          SessionHistory.decodeMessageRowsWithRefs(read, rows),
        )
      })

    return Service.of({
      get: Effect.fnUntraced(function* (sessionID) {
        const row = yield* read
          .select(columns)
          .from(SessionTable)
          .where(eq(SessionTable.id, sessionID))
          .get()
          .pipe(Effect.orDie)
        return row ? fromRow(row) : undefined
      }),
      list: Effect.fn("SessionStore.list")(function* (input = {}) {
        const direction = input.anchor?.direction ?? "next"
        const requestedOrder = input.order ?? "desc"
        const order = direction === "previous" ? (requestedOrder === "asc" ? "desc" : "asc") : requestedOrder
        const sortColumn = SessionTable.time_updated
        const conditions: SQL[] = []
        if ("directory" in input) conditions.push(eq(SessionTable.directory, input.directory))
        if (input.workspaceID) conditions.push(eq(SessionTable.workspace_id, input.workspaceID))
        if ("project" in input) conditions.push(eq(SessionTable.project_id, input.project))
        if ("project" in input && input.subpath !== undefined) conditions.push(eq(SessionTable.path, input.subpath))
        if (input.search) conditions.push(sql`${SessionTable.title} GLOB ${titlePattern(input.search)}`)
        if (input.parentID !== undefined)
          conditions.push(
            input.parentID === null ? isNull(SessionTable.parent_id) : eq(SessionTable.parent_id, input.parentID),
          )
        if (input.archived !== undefined)
          conditions.push(input.archived ? isNotNull(SessionTable.time_archived) : isNull(SessionTable.time_archived))
        if (input.anchor) {
          conditions.push(
            order === "asc"
              ? or(
                  gt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), gt(SessionTable.id, input.anchor.id)),
                )!
              : or(
                  lt(sortColumn, input.anchor.time),
                  and(eq(sortColumn, input.anchor.time), lt(SessionTable.id, input.anchor.id)),
                )!,
          )
        }
        const query = read
          .select(columns)
          .from(SessionTable)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(
            order === "asc" ? asc(sortColumn) : desc(sortColumn),
            order === "asc" ? asc(SessionTable.id) : desc(SessionTable.id),
          )
        const rows = yield* (input.limit === undefined ? query.all() : query.limit(input.limit).all()).pipe(
          Effect.orDie,
        )
        return (direction === "previous" ? rows.toReversed() : rows).map((row) => fromRow(row))
      }),
      messages: Effect.fn("SessionStore.messages")(function* (input) {
        return (yield* messagePage(input)).messages
      }),
      messagesPage: Effect.fn("SessionStore.messagesPage")((input) => messagePage(input)),
      messagesWithRefs: Effect.fn("SessionStore.messagesWithRefs")(function* (input) {
        return (yield* messagePageWithRefs(input)).messages
      }),
      messagesPageWithRefs: Effect.fn("SessionStore.messagesPageWithRefs")((input) => messagePageWithRefs(input)),
      context: Effect.fn("SessionStore.context")((sessionID) =>
        SessionHistory.load(read, sessionID, "latest").pipe(
          Effect.map((messages) => [...withBuffered(sessionID, messages)]),
        ),
      ),
      lastAssistantAfter: Effect.fn("SessionStore.lastAssistantAfter")(function* (input) {
        yield* flushDurable(input.sessionID)
        let cursorSeq: number | undefined
        while (true) {
          const rows = yield* read
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.session_id, input.sessionID),
                eq(SessionMessageTable.type, "assistant"),
                input.afterSeq === undefined ? undefined : gt(SessionMessageTable.seq, input.afterSeq),
                cursorSeq === undefined ? undefined : lt(SessionMessageTable.seq, cursorSeq),
              ),
            )
            .orderBy(desc(SessionMessageTable.seq))
            .limit(20)
            .all()
            .pipe(Effect.orDie)
          for (const message of yield* SessionHistory.decodeMessageRows(read, rows)) {
            if (message.type === "assistant" && message.time.completed !== undefined && message.error === undefined)
              return message
          }
          if (rows.length < 20) return undefined
          cursorSeq = rows[rows.length - 1]!.seq
        }
      }),
      message: Effect.fn("SessionStore.message")(function* (messageID) {
        const row = yield* messageRow(messageID)
        if (!row) return undefined
        const [message] = yield* SessionHistory.decodeMessageRows(read, [row]).pipe(Effect.orDie)
        if (!message) return undefined
        const [merged] = withBuffered(row.session_id, [message])
        return { sessionID: row.session_id, message: LiveToolMetadata.overlay(merged) }
      }),
      messageWithRefs: Effect.fn("SessionStore.messageWithRefs")(function* (messageID) {
        const row = yield* messageRow(messageID)
        if (!row) return undefined
        const [message] = yield* SessionHistory.decodeMessageRowsWithRefs(read, [row]).pipe(Effect.orDie)
        if (!message) return undefined
        const [merged] = withBuffered(row.session_id, [message])
        return { sessionID: row.session_id, message: LiveToolMetadata.overlay(merged) }
      }),
      listSuspended: Effect.fn("SessionStore.listSuspended")(function* () {
        return yield* read
          .select({ sessionID: SessionTable.id })
          .from(SessionTable)
          .where(isNotNull(SessionTable.time_suspended))
          .all()
          .pipe(
            Effect.orDie,
            Effect.map((rows) => rows.map((row) => row.sessionID)),
          )
      }),
      claim: Effect.fn("SessionStore.claim")(function* (sessionID) {
        // The null guard makes re-claiming a still-claimed Session a zero-row
        // no-op (a resumed turn re-claims through the same started hook).
        // Claim bookkeeping never counts as user activity: time_updated is
        // pinned so session ordering only moves on real changes. A new claim is
        // a new generation, so it drops the continuation marker of the previous
        // one; a resumed turn keeps its claim and therefore its marker.
        yield* db
          .update(SessionTable)
          .set({ time_suspended: Date.now(), resume_notice: null, time_updated: sql`${SessionTable.time_updated}` })
          .where(and(eq(SessionTable.id, sessionID), isNull(SessionTable.time_suspended)))
          .run()
          .pipe(Effect.orDie)
      }),
      release: Effect.fn("SessionStore.release")(function* (sessionID, wakeThroughSeq) {
        // A terminal retires wakes this execution started with. A later admission may
        // have rung the doorbell during settlement and still need a successor.
        if (wakeThroughSeq !== undefined) yield* SessionInbox.retireWakes(db, sessionID, wakeThroughSeq)
        yield* db
          .update(SessionTable)
          .set({ time_suspended: null, resume_attempts: 0, time_updated: sql`${SessionTable.time_updated}` })
          .where(eq(SessionTable.id, sessionID))
          .run()
          .pipe(Effect.orDie)
      }),
      releaseOrphanedChildClaims: Effect.fn("SessionStore.releaseOrphanedChildClaims")(() =>
        db
          .update(SessionTable)
          .set({ time_suspended: null, resume_attempts: 0, time_updated: sql`${SessionTable.time_updated}` })
          .where(
            and(
              isNotNull(SessionTable.time_suspended),
              notInArray(SessionTable.parent_id, db.select({ id: SessionTable.id }).from(SessionTable)),
            ),
          )
          .run()
          .pipe(Effect.orDie, Effect.asVoid),
      ),
      countResume: Effect.fn("SessionStore.countResume")(function* (sessionID) {
        const row = yield* db
          .update(SessionTable)
          .set({
            resume_attempts: sql`${SessionTable.resume_attempts} + 1`,
            time_updated: sql`${SessionTable.time_updated}`,
          })
          .where(eq(SessionTable.id, sessionID))
          .returning({ attempts: SessionTable.resume_attempts, claim: SessionTable.time_suspended })
          .get()
          .pipe(Effect.orDie)
        return row
      }),
      markResumeNotice: Effect.fn("SessionStore.markResumeNotice")(function* (sessionID, claim) {
        const row = yield* db
          .update(SessionTable)
          .set({ resume_notice: claim, time_updated: sql`${SessionTable.time_updated}` })
          .where(
            and(
              eq(SessionTable.id, sessionID),
              eq(SessionTable.time_suspended, claim),
              or(isNull(SessionTable.resume_notice), sql`${SessionTable.resume_notice} != ${claim}`),
            ),
          )
          .returning({ id: SessionTable.id })
          .get()
          .pipe(Effect.orDie)
        return row !== undefined
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

// SQLite's LIKE folds case for ASCII only, and none of our drivers (bun, node, Durable Objects) ships ICU or lets us
// register a lowercase function everywhere. GLOB is case-sensitive but supports character classes, so each cased
// letter becomes a class of its single-character case forms ("т" -> "[тТ]"). The LIKE wildcards % and _ keep their
// meaning, and GLOB metacharacters are wrapped in a class so they stay literal as they were under LIKE.
function titlePattern(search: string) {
  const chars = Array.from(search, (char) => {
    if (char === "%") return "*"
    if (char === "_") return "?"
    const cases = new Set(
      [char, char.toLowerCase(), char.toUpperCase()].filter((form) => Array.from(form).length === 1),
    )
    if (cases.size > 1) return `[${[...cases].join("")}]`
    return "*?[".includes(char) ? `[${char}]` : char
  })
  return `*${chars.join("")}*`
}
