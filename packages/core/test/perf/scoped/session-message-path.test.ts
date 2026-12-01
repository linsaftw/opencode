// Scoped probe for the normal message path: append a user message, load the recent
// history, then append an assistant/tool message. Each variant uses a real in-memory
// SQLite database and the real projector; no mocks. The long variant shares the
// script with the baseline so the cost of a long transcript can be compared directly.
import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, SessionStore.node]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)
const directory = AbsolutePath.make("/project")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }

const percentile = (samples: ReadonlyArray<number>, fraction: number) => {
  const sorted = [...samples].sort((left, right) => left - right)
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)].toFixed(3))
}

const bench = <A, E, R>(scenario: string, run: (index: number) => Effect.Effect<A, E, R>, verify: (value: A) => void) =>
  Effect.gen(function* () {
    const iterations = 11
    const warmup = 2
    for (let index = -warmup; index < 0; index++) yield* run(index).pipe(Effect.asVoid)
    const wall: number[] = []
    const cpu: number[] = []
    for (let index = 0; index < iterations; index++) {
      const before = process.cpuUsage()
      const started = performance.now()
      const value = yield* run(index)
      wall.push(performance.now() - started)
      const used = process.cpuUsage(before)
      cpu.push((used.user + used.system) / 1000)
      verify(value)
    }
    console.log(
      JSON.stringify({
        scenario,
        count: iterations,
        warmup,
        medianWallMs: percentile(wall, 0.5),
        p95WallMs: percentile(wall, 0.95),
        medianCpuMs: percentile(cpu, 0.5),
        p95CpuMs: percentile(cpu, 0.95),
      }),
    )
  })

const session = (name: string, messages: number) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const id = Session.ID.make(`ses_message_path_${name}`)
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, slug: name, directory, title: name, version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const now = Date.now()
    // Durable events start their aggregate sequence at 1; leave that range free for the measured appends.
    for (let start = 0; start < messages; start += 500) {
      const rows = Array.from({ length: Math.min(500, messages - start) }, (_, offset) => {
        const index = start + offset
        return `('msg_seed_${name}_${index}', '${id}', 'user', ${index + 100_000}, ${now}, ${now}, '{"text":"seed ${index} walrus","time":{"created":${now}}}')`
      })
      yield* db
        .run(
          sql.raw(
            `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`,
          ),
        )
        .pipe(Effect.orDie)
    }
    return id
  })

const messagePath = (sessionID: Session.ID, index: number) =>
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const inbox = yield* SessionInbox.Service
    const store = yield* SessionStore.Service
    const suffix = index < 0 ? `warm${-index}` : String(index)
    const userID = SessionMessage.ID.make(`msg_path_user_${sessionID}_${suffix}`)
    const assistantID = SessionMessage.ID.make(`msg_path_assistant_${sessionID}_${suffix}`)
    yield* inbox.admit({
      id: userID,
      sessionID,
      item: { type: "user", payload: { text: `append ${suffix}` }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: userID })
    const history = yield* store.context(sessionID)
    yield* bus.publish(SessionEvent.Step.Started, {
      sessionID,
      assistantMessageID: assistantID,
      agent: Agent.defaultID,
      model,
      started: 1,
    })
    yield* bus.publish(SessionEvent.Text.Started, { sessionID, assistantMessageID: assistantID, ordinal: 0 })
    yield* bus.publish(SessionEvent.Text.Ended, { sessionID, assistantMessageID: assistantID, ordinal: 0, text: "answer" })
    yield* bus.publish(SessionEvent.Tool.Input.Started, { sessionID, assistantMessageID: assistantID, id: "call_1", name: "read" })
    yield* bus.publish(SessionEvent.Tool.Called, { sessionID, assistantMessageID: assistantID, id: "call_1", input: { path: "a.ts" }, executed: true })
    yield* bus.publish(SessionEvent.Tool.Success, { sessionID, assistantMessageID: assistantID, id: "call_1", executed: true, content: [{ type: "text", text: "A" }] })
    yield* bus.publish(SessionEvent.Step.Ended, {
      sessionID,
      assistantMessageID: assistantID,
      finish: "stop",
      cost: Money.USD.make(0),
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    const stored = yield* store.message(assistantID)
    return { history, stored }
  })

const verify = (value: { history: ReadonlyArray<unknown>; stored: unknown }) => {
  expect(value.history.length).toBeGreaterThan(0)
  expect(value.stored).toBeDefined()
}

it.effect("baseline message path", () =>
  Effect.gen(function* () {
    const sessionID = yield* session("baseline", 100)
    yield* bench("baseline-short-session", (index) => messagePath(sessionID, index), verify)
  }), 120_000)

it.effect("long session message path", () =>
  Effect.gen(function* () {
    const sessionID = yield* session("long", 6_000)
    yield* bench("long-session", (index) => messagePath(sessionID, index), verify)
  }), 120_000)
