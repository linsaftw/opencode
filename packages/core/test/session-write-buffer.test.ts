import { describe, expect } from "bun:test"
import { asc, eq } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { EventTable } from "@opencode/core/event/sql"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionWriteBuffer } from "@opencode/core/session/write-buffer"
import { Event } from "@opencode/schema/event"
import { SessionEvent } from "@opencode/schema/session-event"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node]), [
    Bus.node.replace(Bus.configured({ persist: true })),
  ]),
)

const sessionID = Session.ID.make("ses_write_buffer")
const messageID = SessionMessage.ID.make("msg_write_buffer")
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
      expect(buffer.pending().count).toBe(8192)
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
