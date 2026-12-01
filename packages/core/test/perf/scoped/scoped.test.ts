import { expect } from "bun:test"
import { Effect } from "effect"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { decodeSnapshot } from "@opencode/core/models-dev"
import { Project } from "@opencode/core/project"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"
import snapshotText from "../../../src/models-dev/snapshot.txt" with { type: "text" }
import { benchmark } from "./benchmark"
import { longSessionID, messageID, seed } from "./fixture"

const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionInbox.node,
    SessionStore.node,
    SessionSearch.node,
  ]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)
const suffix = (index: number) => (index < 0 ? `w${-index}` : String(index))

it.effect(
  "append a user message with text to a 10k-message session",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seed(db, { messages: 10_000, sessions: 100 })
      const inbox = yield* SessionInbox.Service
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      // User text lives in the session_message row in this schema (session_part holds assistant content),
      // so admit + InboxDelivered is the closest real append path for a user message with text.
      yield* benchmark("append-user-message-to-long-session", {
        run: (index) =>
          Effect.gen(function* () {
            const id = SessionMessage.ID.make(`msg_scoped_append_${suffix(index)}`)
            yield* inbox.admit({
              id,
              sessionID: longSessionID,
              item: { type: "user", payload: { text: `benchmark append ${index}` }, delivery: "steer" },
            })
            yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: longSessionID, inboxID: id })
            return yield* store.message(id)
          }),
        verify: (stored) => {
          expect(stored).toBeDefined()
          expect(stored?.message.type).toBe("user")
        },
      })
    }),
  120_000,
)

it.effect(
  "read recent messages and a message by ID from a 10k-message session",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seed(db, { messages: 10_000, sessions: 100 })
      const store = yield* SessionStore.Service
      const known = messageID(9_999)
      yield* benchmark("read-recent-and-by-id-from-long-session", {
        run: () =>
          Effect.gen(function* () {
            const recent = yield* store.messages({ sessionID: longSessionID, limit: 50, order: "desc" })
            const byID = yield* store.message(known)
            return { recent, byID }
          }),
        verify: ({ recent, byID }) => {
          expect(recent).toHaveLength(50)
          expect(byID).toBeDefined()
        },
      })
    }),
  120_000,
)

it.effect(
  "append one durable event and fold its projection",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seed(db, { messages: 0, sessions: 1 })
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      yield* benchmark("append-durable-event-and-fold", {
        run: (index) =>
          Effect.gen(function* () {
            const title = `Folded title ${suffix(index)}`
            yield* bus.publish(SessionEvent.Renamed, { sessionID: longSessionID, title })
            return yield* store.get(longSessionID)
          }),
        verify: (session, index) => {
          expect(session?.title).toBe(`Folded title ${suffix(index)}`)
        },
      })
    }),
  120_000,
)

it.effect(
  "update the session search index after a message append",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seed(db, { messages: 0, sessions: 1 })
      const ensured = yield* SessionSearchIndex.ensure(db)
      expect(ensured.status).toBe("ready")
      const inbox = yield* SessionInbox.Service
      const bus = yield* Bus.Service
      const search = yield* SessionSearch.Service
      yield* benchmark("session-search-index-after-message-append", {
        run: (index) =>
          Effect.gen(function* () {
            const id = SessionMessage.ID.make(`msg_scoped_search_${suffix(index)}`)
            const token = `zephyr${suffix(index)}`
            yield* inbox.admit({
              id,
              sessionID: longSessionID,
              item: { type: "user", payload: { text: `${token} scoped index probe` }, delivery: "steer" },
            })
            yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: longSessionID, inboxID: id })
            return yield* search.search({ query: token, sessionID: longSessionID, limit: 1 })
          }),
        verify: (output) => {
          expect("results" in output && Array.isArray(output.results) && output.results.length > 0).toBe(true)
        },
      })
    }),
  120_000,
)

// The service get() path is cache-backed and would measure its memo; decodeSnapshot is the real uncached
// catalog build. The shipped 10 MB snapshot is trimmed to a fixed subset at setup so one run stays under 1s.
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null
const snapshot = JSON.parse(snapshotText) as Record<string, unknown>
const providers = Object.entries(snapshot)
  .flatMap(([key, value]) => (key !== "meta" && isRecord(value) ? [[key, value] as const] : []))
  .slice(0, 8)
const catalogFixture = JSON.stringify({
  meta: snapshot.meta,
  ...Object.fromEntries(
    providers.map(([key, value]) => {
      const models = isRecord(value.models) ? Object.fromEntries(Object.entries(value.models).slice(0, 8)) : value.models
      return [key, { ...value, models }]
    }),
  ),
})

it.effect(
  "build the provider/model catalog from a fixed snapshot fixture",
  () =>
    Effect.gen(function* () {
      yield* benchmark("build-provider-model-catalog-from-fixture", {
        iterations: 7,
        run: () => decodeSnapshot(catalogFixture),
        verify: (catalog) => {
          expect(catalog.length).toBeGreaterThan(0)
          expect(catalog.reduce((total, provider) => total + provider.models.length, 0)).toBeGreaterThan(0)
        },
      })
    }),
  120_000,
)

it.effect(
  "rebuild the session list/index after an update",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seed(db, { messages: 0, sessions: 100 })
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const search = yield* SessionSearch.Service
      yield* benchmark("session-list-rebuild-after-update", {
        run: (index) =>
          Effect.gen(function* () {
            const title = `Listed title ${suffix(index)}`
            yield* bus.publish(SessionEvent.Renamed, { sessionID: longSessionID, title })
            const sessions = yield* store.list({ project: Project.ID.global, limit: 100 })
            const listed = yield* search.search({ projectID: Project.ID.global, limit: 100 })
            return { sessions, listed, title }
          }),
        verify: ({ sessions, listed, title }) => {
          expect(sessions).toHaveLength(100)
          expect("sessions" in listed && (listed.sessions?.length ?? 0)).toBe(100)
          expect(sessions.some((session) => session.title === title)).toBe(true)
          expect("sessions" in listed && (listed.sessions?.some((session) => session.title === title) ?? false)).toBe(true)
        },
      })
    }),
  120_000,
)
