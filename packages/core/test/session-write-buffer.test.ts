import { describe, expect } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import path from "path"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { ProjectTable } from "@opencode/core/project/sql"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessageTable, SessionPartTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SessionWriteBuffer } from "@opencode/core/session/write-buffer"
import { Agent } from "@opencode/schema/agent"
import { Event } from "@opencode/schema/event"
import { Model } from "@opencode/schema/model"
import { Project } from "@opencode/schema/project"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath } from "@opencode/schema/schema"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { testEffect } from "./lib/effect"
import { tmpdirScoped } from "./fixture/tmpdir"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

const itStore = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, SessionStore.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

const sessionID = Session.ID.make("ses_write_buffer")
const messageID = SessionMessage.ID.make("msg_write_buffer")
const otherSessionID = Session.ID.make("ses_write_buffer_other")
const assistantModel = { providerID: Provider.ID.make("anthropic"), id: Model.ID.make("claude-sonnet-4-5") }
const directory = AbsolutePath.make("/project")

/** A persisted session plus the database and bus, for store-level read tests. */
const seedSession = Effect.gen(function* () {
  const database = yield* Database.Service
  const bus = yield* Bus.Service
  yield* database.db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .run()
  yield* bus.publish(SessionEvent.Created, {
    sessionID,
    projectID: Project.ID.global,
    location: { directory },
    slug: "write-buffer-test",
    version: "test",
  })
  return { database, bus }
})

/** An assistant row the way an older build wrote it: inline content, no part rows. */
const insertInlineAssistant = (database: Database.Interface, text: string) =>
  database.db
    .insert(SessionMessageTable)
    .values({
      id: messageID,
      session_id: sessionID,
      seq: 0,
      type: "assistant",
      time_created: 0,
      time_updated: 0,
      data: {
        agent: Agent.ID.make("build"),
        model: assistantModel,
        content: [{ type: "text", text }],
        time: { created: 0 },
      },
    })
    .run()
const delta = (value: string, ordinal = 0) => ({
  sessionID,
  assistantMessageID: messageID,
  ordinal,
  delta: value,
})

/** A buffer whose writer blocks until `gate` resolves, so appends stay pending deterministically. */
const blockedBuffer = () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>()
    const batches: number[] = []
    const buffer = yield* SessionWriteBuffer.make({
      commit: (items) =>
        Deferred.await(gate).pipe(
          Effect.tap(() => Effect.sync(() => batches.push(items.length))),
          Effect.as([] as Event.Payload[]),
        ),
    })
    return { buffer, gate, batches }
  })

describe("session write buffer", () => {
  it.effect("append returns the payload locally and barrier flushes one batch", () =>
    Effect.gen(function* () {
      const { buffer, gate, batches } = yield* blockedBuffer()
      const first = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      expect(first.type).toBe(SessionEvent.Text.Delta.type)
      expect(first.data).toEqual(delta("a"))
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("b"))
      expect(buffer.pending(sessionID)).toEqual({ count: 2, bytes: expect.any(Number) })
      expect(buffer.snapshot(sessionID).map((event) => (event.data as { delta: string }).delta)).toEqual(["a", "b"])
      const barrier = yield* Effect.forkScoped(buffer.barrier(sessionID))
      yield* Effect.yieldNow
      // The writer holds the batch until the commit gate opens.
      expect(buffer.pending(sessionID).count).toBe(2)
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(barrier)
      expect(buffer.pending(sessionID).count).toBe(0)
      expect(batches).toEqual([2])
    }),
  )

  it.effect("deterministic ids repeat for the same key", () =>
    Effect.gen(function* () {
      const { buffer, gate } = yield* blockedBuffer()
      const one = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"), { key: "fragment:0" })
      const two = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"), { key: "fragment:0" })
      const three = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("b"), { key: "fragment:1" })
      expect(one.id).toBe(two.id)
      expect(three.id).not.toBe(one.id)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.barrier(sessionID)
    }),
  )

  it.effect("bounds a session and forces a flush without blocking append", () =>
    Effect.gen(function* () {
      const { buffer, gate } = yield* blockedBuffer()
      yield* Effect.forEach(
        Array.from({ length: 600 }, (_, index) => index),
        (index) => buffer.append(sessionID, SessionEvent.Text.Delta, delta(`${index}`, index)),
        { discard: true },
      )
      expect(buffer.pending(sessionID).count).toBe(600)
      expect(buffer.degraded().forced).toBeGreaterThan(0)
      expect(buffer.degraded().dropped).toBe(0)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.barrier(sessionID)
      expect(buffer.pending(sessionID).count).toBe(0)
    }),
  )

  it.effect("drops past the hard global ceiling and counts it as degraded", () =>
    Effect.gen(function* () {
      const { buffer, gate } = yield* blockedBuffer()
      yield* Effect.forEach(
        Array.from({ length: 8200 }, (_, index) => index),
        (index) => buffer.append(sessionID, SessionEvent.Text.Delta, delta("x", index)),
        { discard: true },
      )
      expect(buffer.degraded().dropped).toBeGreaterThan(0)
      expect(buffer.pending().count).toBeLessThan(8200)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.barrier(sessionID)
    }),
  )

  it.effect("falls back to a synchronous publish past the per-session hard cap", () =>
    Effect.gen(function* () {
      const { buffer, gate } = yield* blockedBuffer()
      let published = 0
      yield* Effect.forEach(
        Array.from({ length: 2100 }, (_, index) => index),
        (index) =>
          buffer.append(sessionID, SessionEvent.Text.Delta, delta("x", index), {
            fallback: () =>
              Effect.sync(() => {
                published++
                return {
                  id: Event.ID.create(),
                  created: 0,
                  type: SessionEvent.Text.Delta.type,
                  data: delta("x", index),
                } as Event.Payload
              }),
          }),
        { discard: true },
      )
      expect(buffer.degraded().fallback).toBeGreaterThan(0)
      expect(published).toBeGreaterThan(0)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.barrier(sessionID)
    }),
  )

  it.effect("discard drops pending events and settles waiters", () =>
    Effect.gen(function* () {
      const { buffer } = yield* blockedBuffer()
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("b"))
      yield* buffer.discard(sessionID)
      expect(buffer.pending(sessionID).count).toBe(0)
      // No gate release: the barrier must resolve because nothing is left to commit.
      yield* buffer.barrier(sessionID)
    }),
  )

  it.effect("snapshot reports a deterministic id once", () =>
    Effect.gen(function* () {
      const { buffer, gate } = yield* blockedBuffer()
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"), { key: "fragment:0" })
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"), { key: "fragment:0" })
      expect(buffer.pending(sessionID).count).toBe(2)
      expect(buffer.snapshot(sessionID).length).toBe(1)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.barrier(sessionID)
    }),
  )

  it.effect("a barrier on one session drains other sessions sharing the writer", () =>
    Effect.gen(function* () {
      const { buffer, gate, batches } = yield* blockedBuffer()
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      yield* buffer.append(otherSessionID, SessionEvent.Text.Delta, { ...delta("b"), sessionID: otherSessionID })
      const barrier = yield* Effect.forkScoped(buffer.barrier(sessionID))
      yield* Effect.yieldNow
      expect(buffer.pending(sessionID).count).toBe(1)
      expect(buffer.pending(otherSessionID).count).toBe(1)
      yield* Deferred.succeed(gate, undefined)
      yield* Fiber.join(barrier)
      expect(buffer.pending(sessionID).count).toBe(0)
      expect(buffer.pending(otherSessionID).count).toBe(0)
      expect(batches).toEqual([2])
    }),
  )

  it.effect("measures each appended event once, not again when it is removed", () =>
    Effect.gen(function* () {
      const { buffer, gate } = yield* blockedBuffer()
      let serialized = 0
      const data = {
        sessionID,
        assistantMessageID: messageID,
        ordinal: 0,
        delta: "x",
        toJSON: () => {
          serialized++
          return { sessionID, assistantMessageID: messageID, ordinal: 0, delta: "x" }
        },
      }
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, data as never)
      expect(serialized).toBe(1)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.barrier(sessionID)
      expect(serialized).toBe(1)
    }),
  )

  it.effect("coalesces a burst of appends into a bounded number of flushes and commits each event once", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const batches: string[][] = []
      const buffer = yield* SessionWriteBuffer.make({
        commit: (items) =>
          Deferred.await(gate).pipe(
            Effect.tap(() => Effect.sync(() => batches.push(items.map((item) => item.id)))),
            Effect.as([] as Event.Payload[]),
          ),
      })
      const sessions = ["ses_burst_1", "ses_burst_2", "ses_burst_3", "ses_burst_4", "ses_burst_5"]
      const ids: string[] = []
      yield* Effect.forEach(
        Array.from({ length: 20 }, (_, index) => index),
        (index) =>
          Effect.forEach(
            sessions,
            (session) =>
              Effect.gen(function* () {
                const event = yield* buffer.append(Session.ID.make(session), SessionEvent.Text.Delta, {
                  ...delta(`${session}-${index}`, index),
                  sessionID: Session.ID.make(session),
                })
                ids.push(event.id)
              }),
            { discard: true },
          ),
        { discard: true },
      )
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.flush
      const committed = batches.flat()
      expect(committed.length).toBe(ids.length)
      expect(new Set(committed).size).toBe(ids.length)
      expect(batches.length).toBeLessThanOrEqual(4)
      expect(buffer.pending().count).toBe(0)
    }),
  )

  it.effect("keeps a recreated session entry when the old one is discarded during a commit", () =>
    Effect.gen(function* () {
      const batches: string[][] = []
      let buffer: SessionWriteBuffer.Interface
      let afterID: string | undefined
      let reseeded = false
      buffer = yield* SessionWriteBuffer.make({
        commit: (items) =>
          Effect.sync(() => batches.push(items.map((item) => item.id))).pipe(
            Effect.tap(() =>
              reseeded
                ? Effect.void
                : Effect.gen(function* () {
                    reseeded = true
                    yield* buffer.discard(sessionID)
                    afterID = (yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("after"))).id
                  }),
            ),
            Effect.as([] as Event.Payload[]),
          ),
      })
      yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("before"))
      yield* buffer.flush
      expect(afterID).toBeDefined()
      expect(batches.flat()).toContain(afterID!)
      expect(buffer.pending(sessionID).count).toBe(0)
    }),
  )

  it.effect("hard pressure partitions every accepted event into exactly one buffered or fallback commit", () =>
    Effect.gen(function* () {
      const { buffer, gate, batches } = yield* blockedBuffer()
      const accepted: string[] = []
      const fellBack: string[] = []
      yield* Effect.forEach(
        Array.from({ length: 2100 }, (_, index) => index),
        (index) =>
          Effect.gen(function* () {
            const event = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("x", index), {
              fallback: (id) =>
                Effect.sync(() => {
                  fellBack.push(id)
                  return { id, created: 0, type: SessionEvent.Text.Delta.type, data: delta("x", index) } as Event.Payload
                }),
            })
            accepted.push(event.id)
          }),
        { discard: true },
      )
      // The writer is gated, so overflow starts at the per-session hard cap and only then.
      expect(fellBack).toEqual(accepted.slice(2048))
      expect(buffer.pending(sessionID).count).toBe(2048)
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.flush
      expect(batches).toEqual([2048])
      expect(buffer.pending().count).toBe(0)
      // Every accepted event was committed or fell back exactly once.
      expect(accepted.length).toBe(2100)
      expect(new Set([...accepted.slice(0, 2048), ...fellBack]).size).toBe(2100)
    }),
  )

  it.effect("a timed-out barrier acknowledges nothing, and a later flush commits each event once", () =>
    Effect.gen(function* () {
      const { buffer, gate, batches } = yield* blockedBuffer()
      const first = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      const waiting = yield* Effect.forkScoped(buffer.barrier(sessionID))
      yield* TestClock.adjust("5 seconds")
      yield* Fiber.join(waiting)
      // The batch is still uncommitted: the barrier returned by degrading, not by acking.
      expect(batches).toEqual([])
      expect(buffer.pending(sessionID).count).toBe(1)
      expect(buffer.snapshot(sessionID).map((event) => event.id)).toEqual([first.id])
      // The Session is now synchronous; new appends fall back rather than queue behind the writer.
      const fellBack: string[] = []
      const second = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("b"), {
        fallback: (id) =>
          Effect.sync(() => {
            fellBack.push(id)
            return { id, created: 0, type: SessionEvent.Text.Delta.type, data: delta("b") } as Event.Payload
          }),
      })
      expect(fellBack).toEqual([second.id])
      yield* Deferred.succeed(gate, undefined)
      yield* buffer.flush
      expect(batches).toEqual([1])
      expect(buffer.pending(sessionID).count).toBe(0)
    }),
  )

  it.effect("a transient commit failure is retried and does not fail a waiting barrier", () =>
    Effect.gen(function* () {
      const committed: string[][] = []
      let attempts = 0
      const buffer = yield* SessionWriteBuffer.make({
        commit: (items) =>
          Effect.suspend(() => {
            attempts++
            if (attempts <= 2) return Effect.fail(new Error("transient commit failure"))
            return Effect.sync(() => {
              committed.push(items.map((item) => item.id))
              return [] as Event.Payload[]
            })
          }),
      })
      const first = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      const second = yield* buffer.append(sessionID, SessionEvent.Text.Delta, delta("b"))
      const waiting = yield* Effect.forkScoped(buffer.barrier(sessionID))
      for (let tick = 0; tick < 20 && attempts <= 2; tick++) {
        yield* TestClock.adjust("25 millis")
        yield* Effect.yieldNow
      }
      yield* Fiber.join(waiting)
      expect(attempts).toBe(3)
      expect(committed).toEqual([[first.id, second.id]])
      expect(buffer.pending(sessionID).count).toBe(0)
    }),
  )
})

describe("file-backed write-buffer durability", () => {
  /** A disposable WAL database: the read-only sidecar shows only committed rows. */
  const withFileDatabase = <A, E>(body: Effect.Effect<A, E, Database.Service | Bus.Service>) =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const layer = AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node]), [
        Database.node.replace(Database.configured({ path: path.join(tmp.path, "wal.db") })),
        Bus.node.replace(Bus.configured({ persist: true })),
        Global.node.replace(Global.layerWith({ data: tmp.path })),
      ])
      return yield* Effect.provide(Layer.fresh(layer))(body)
    })

  it.effect("an accepted durable event is invisible before commit and survives discard then recreate", () =>
    withFileDatabase(
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const database = yield* Database.Service
        const id = Event.ID.make("evt_wal_durable_1")
        const data = { sessionID, assistantMessageID: messageID }
        const rows = () =>
          database.read
            .select({ id: EventTable.id, seq: EventTable.seq })
            .from(EventTable)
            .where(eq(EventTable.aggregate_id, sessionID))
            .all()
            .pipe(Effect.orDie)
        yield* bus.publishDeferred(SessionEvent.Step.FirstToken, data, { id })
        // The write is accepted into the buffer but not committed: the read sidecar must not see it.
        expect(yield* rows()).toEqual([])
        expect(bus.buffer.pendingDurable(sessionID)).toBe(true)
        // A crash before the flush drops the buffered event; it never reached a durable ack.
        yield* bus.buffer.discard(sessionID)
        expect(yield* rows()).toEqual([])
        expect(bus.buffer.pendingDurable(sessionID)).toBe(false)
        // Recovery republishes the same deterministic id: exactly one row, at the first sequence.
        yield* bus.publishDeferred(SessionEvent.Step.FirstToken, data, { id })
        yield* bus.buffer.barrier(sessionID)
        expect(yield* rows()).toEqual([{ id, seq: 0 }])
        expect(bus.buffer.pendingDurable(sessionID)).toBe(false)
      }),
    ),
  )
})

describe("bus batched commit", () => {
  it.effect("publishes buffered ephemeral fragments in append order after a barrier", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const seen: string[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.Text.Delta.type) seen.push((event.data as { delta: string }).delta)
        }),
      )
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Delta, delta("b"))
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Delta, delta("c"))
      yield* bus.buffer.barrier(sessionID)
      expect(seen).toEqual(["a", "b", "c"])
      expect(bus.buffer.pending(sessionID).count).toBe(0)
    }),
  )

  it.effect("rebases buffered durable events on the latest durable sequence", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const projected: string[] = []
      yield* bus.project(SessionEvent.Step.FirstToken, (event) =>
        Effect.sync(() => {
          projected.push(event.id)
        }),
      )
      yield* bus.publish(SessionEvent.Step.FirstToken, { sessionID, assistantMessageID: messageID })
      const bufferedID = Event.ID.make("evt_buffer_durable_1")
      yield* bus.buffer.append(
        sessionID,
        SessionEvent.Step.FirstToken,
        { sessionID, assistantMessageID: messageID },
        { id: bufferedID },
      )
      yield* bus.buffer.barrier(sessionID)
      const rows = yield* database.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .orderBy(asc(EventTable.seq))
        .all()
      expect(rows.map((row) => row.seq)).toEqual([0, 1])
      expect(rows[1].id).toBe(bufferedID)
      expect(projected).toContain(bufferedID)
    }),
  )

  it.effect("dedupes deterministic ids already committed in the same batch", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const database = yield* Database.Service
      const duplicateID = Event.ID.make("evt_buffer_duplicate_1")
      yield* bus.buffer.append(
        sessionID,
        SessionEvent.Step.FirstToken,
        { sessionID, assistantMessageID: messageID },
        { id: duplicateID },
      )
      yield* bus.buffer.append(
        sessionID,
        SessionEvent.Step.FirstToken,
        { sessionID, assistantMessageID: messageID },
        { id: duplicateID },
      )
      yield* bus.buffer.barrier(sessionID)
      const rows = yield* database.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
      expect(rows.length).toBe(1)
      expect(rows[0].id).toBe(duplicateID)
    }),
  )

  it.effect("flushes buffered fragments before a durable step boundary", () =>
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const seen: string[] = []
      yield* bus.listen((event) =>
        Effect.sync(() => {
          if (event.type === SessionEvent.Text.Delta.type || event.type === SessionEvent.Step.FirstToken.type)
            seen.push(event.type)
        }),
      )
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Delta, delta("a"))
      yield* bus.buffer.barrier(sessionID)
      yield* bus.publish(SessionEvent.Step.FirstToken, { sessionID, assistantMessageID: messageID })
      expect(seen).toEqual([SessionEvent.Text.Delta.type, SessionEvent.Step.FirstToken.type])
    }),
  )
})

describe("history read-your-writes overlay", () => {
  it.effect("folds buffered text and reasoning deltas onto the last matching part", () =>
    Effect.gen(function* () {
      const message = {
        id: messageID,
        type: "assistant",
        content: [
          { type: "text", text: "hel" },
          { type: "reasoning", text: "why" },
        ],
      } as unknown as SessionMessage.Info
      const buffered = [
        {
          id: Event.ID.create(),
          created: 0,
          type: SessionEvent.Text.Delta.type,
          data: delta("lo"),
        },
        {
          id: Event.ID.create(),
          created: 0,
          type: SessionEvent.Reasoning.Delta.type,
          data: { sessionID, assistantMessageID: messageID, ordinal: 1, delta: "?" },
        },
      ] as unknown as Event.Payload[]
      const [merged] = SessionHistory.overlayBufferedDeltas([message], buffered)
      expect(merged.type).toBe("assistant")
      if (merged.type !== "assistant") return
      expect(merged.content[0]).toEqual({ type: "text", text: "hello" })
      expect(merged.content[1]).toEqual({ type: "reasoning", text: "why?" })
    }),
  )
})

describe("store read-your-writes overlay", () => {
  itStore.effect("messages, context and message see buffered deltas before the flush", () =>
    Effect.gen(function* () {
      const { database, bus } = yield* seedSession
      yield* insertInlineAssistant(database, "hel")
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Delta, delta("lo"))
      const store = yield* SessionStore.Service
      const text = (message: SessionMessage.Info | undefined) =>
        message?.type === "assistant" && message.content[0]?.type === "text" ? message.content[0].text : undefined
      expect(text((yield* store.messages({ sessionID }))[0])).toBe("hello")
      expect(text((yield* store.context(sessionID))[0])).toBe("hello")
      expect(text((yield* store.message(messageID))?.message)).toBe("hello")
    }),
  )

  itStore.effect("does not duplicate projected parts for a retried deterministic id", () =>
    Effect.gen(function* () {
      const { database, bus } = yield* seedSession
      yield* database.db
        .insert(SessionMessageTable)
        .values({
          id: messageID,
          session_id: sessionID,
          seq: 0,
          type: "assistant",
          time_created: 0,
          time_updated: 0,
          data: {
            agent: Agent.ID.make("build"),
            model: assistantModel,
            content: [],
            time: { created: 0 },
          },
        })
        .run()
      const eventID = Event.ID.make("evt_buffer_text_started_1")
      const data = { sessionID, assistantMessageID: messageID, ordinal: 0 }
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Started, data, { id: eventID })
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Started, data, { id: eventID })
      yield* bus.buffer.barrier(sessionID)
      const parts = () =>
        database.db
          .select()
          .from(SessionPartTable)
          .where(eq(SessionPartTable.message_id, messageID))
          .all()
      expect((yield* parts()).length).toBe(1)
      // A retry after the first flush must not append a second text part.
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Started, data, { id: eventID })
      yield* bus.buffer.barrier(sessionID)
      expect((yield* parts()).length).toBe(1)
    }),
  )

  itStore.effect("crash recovery keeps durable claim and inbox while dropping buffered fragments", () =>
    Effect.gen(function* () {
      const { bus } = yield* seedSession
      const inbox = yield* SessionInbox.Service
      const store = yield* SessionStore.Service
      yield* store.claim(sessionID)
      const inboxID = SessionMessage.ID.make("msg_crash_inbox")
      yield* inbox.admit({
        id: inboxID,
        sessionID,
        item: { type: "user", payload: { text: "survive the crash" }, delivery: "queue" },
      })
      yield* bus.buffer.append(sessionID, SessionEvent.Text.Delta, delta("lost fragment"))
      // A process death drops buffered fragments; durable lifecycle rows stay intact.
      yield* bus.buffer.discard(sessionID)
      expect(yield* store.get(sessionID)).toBeDefined()
      expect(yield* store.listSuspended()).toContain(sessionID)
      expect((yield* inbox.list(sessionID)).map((item) => item.id)).toContain(inboxID)
    }),
  )

  itStore.effect("deferred inbox admission is lost before a barrier, so admission stays synchronous", () =>
    Effect.gen(function* () {
      const { bus } = yield* seedSession
      const inbox = yield* SessionInbox.Service
      const inboxID = SessionMessage.ID.make("msg_deferred_admit")
      yield* bus.publishDeferred(SessionEvent.InboxEnqueued, {
        inboxID,
        sessionID,
        item: { type: "user", payload: { text: "pending" }, delivery: "queue" },
      })
      expect(bus.buffer.pendingDurable(sessionID)).toBe(true)
      // Simulate a crash before the flush: the admitted prompt would vanish.
      yield* bus.buffer.discard(sessionID)
      expect(yield* inbox.list(sessionID)).toHaveLength(0)
      // The synchronous path is durable before it returns.
      yield* inbox.admit({
        id: inboxID,
        sessionID,
        item: { type: "user", payload: { text: "durable" }, delivery: "queue" },
      })
      expect((yield* inbox.list(sessionID)).map((item) => item.id)).toContain(inboxID)
    }),
  )

  itStore.effect("buffered execution claims and releases would break recovery, so they stay synchronous", () =>
    Effect.gen(function* () {
      const { bus } = yield* seedSession
      const store = yield* SessionStore.Service
      // A buffered claim is not write-ahead durable: a crash before the flush loses it.
      yield* bus.buffer.append(
        sessionID,
        SessionEvent.Execution.Started,
        { sessionID },
        { commit: () => store.claim(sessionID) },
      )
      yield* bus.buffer.discard(sessionID)
      expect(yield* store.listSuspended()).not.toContain(sessionID)
      // The synchronous claim is durable immediately, so recovery can find it.
      yield* store.claim(sessionID)
      expect(yield* store.listSuspended()).toContain(sessionID)
      // A buffered terminal release could resurrect a completed session after a crash.
      yield* bus.buffer.append(
        sessionID,
        SessionEvent.Execution.Succeeded,
        { sessionID },
        { commit: () => store.release(sessionID) },
      )
      yield* bus.buffer.discard(sessionID)
      expect(yield* store.listSuspended()).toContain(sessionID)
      // The synchronous release clears the claim before the terminal is reported.
      yield* store.release(sessionID)
      expect(yield* store.listSuspended()).not.toContain(sessionID)
    }),
  )

  itStore.effect("deferred step start is visible to history, store, and replay before its flush", () =>
    Effect.gen(function* () {
      const { database, bus } = yield* seedSession
      const event = yield* bus.publishDeferred(SessionEvent.Step.Started, {
        sessionID,
        agent: Agent.ID.make("build"),
        model: assistantModel,
        assistantMessageID: messageID,
        started: 0,
      })
      expect(bus.buffer.pendingDurable(sessionID)).toBe(true)
      const history = yield* SessionHistory.load(database.db, sessionID, "latest")
      expect(history.some((message) => message.type === "assistant" && message.id === messageID)).toBe(true)
      const store = yield* SessionStore.Service
      expect((yield* store.context(sessionID)).some((message) => message.id === messageID)).toBe(true)
      // Replay reads the same aggregate: it must observe the flushed deferred event.
      const latest = yield* Bus.latestSequence(database.db, sessionID)
      yield* bus.replay({
        id: Event.ID.create(),
        created: 0,
        aggregateID: sessionID,
        seq: latest + 1,
        type: Bus.versionedType(SessionEvent.Renamed.type, 1),
        data: { sessionID, title: "after deferred" },
      })
      yield* bus.buffer.barrier(sessionID)
      const rows = yield* database.db
        .select()
        .from(EventTable)
        .where(eq(EventTable.aggregate_id, sessionID))
        .all()
      expect(rows.filter((row) => row.id === event.id)).toHaveLength(1)
    }),
  )
})
