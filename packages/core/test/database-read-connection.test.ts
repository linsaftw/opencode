import { expect, test } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Fiber, Layer, type Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable, SessionMessageTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdir } from "./fixture/tmpdir"

const global = (directory: string) => Layer.succeed(Global.Service, Global.make({ data: directory }))

const fileDatabase = (directory: string) =>
  Database.layer({ path: path.join(directory, "read.db") }).pipe(Layer.provide(global(directory)))

const directory = AbsolutePath.make("/project")
const sessionID = Session.ID.make("ses_read_connection")

const storeLayer = (tmp: string) =>
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, SessionStore.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Database.node.replace(Database.configured({ path: path.join(tmp, "store.db") })),
      Global.node.replace(global(tmp)),
    ],
  )

const seedSession = (db: Database.Interface["db"], id = sessionID, title = "read") =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id, project_id: Project.ID.global, slug: "read", directory, title, version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

const runScoped = <A, E>(effect: Effect.Effect<A, E, Database.Service | Scope.Scope>, directory: string) =>
  effect.pipe(Effect.scoped, Effect.provide(fileDatabase(directory)), Effect.runPromise)

const seedAssistant = (db: Database.Interface["db"], id = SessionMessage.ID.make("msg_read_assistant")) =>
  db
    .insert(SessionMessageTable)
    .values({
      id,
      session_id: sessionID,
      type: "assistant",
      seq: 900_000,
      time_created: 1_000,
      time_updated: 1_000,
      data: {
        agent: "build",
        model: { id: "model", providerID: "provider" },
        content: [{ type: "text", text: "committed assistant" }],
        time: { created: 1_000, completed: 2_000 },
      },
    })
    .run()
    .pipe(Effect.orDie)

const createTable = (db: Database.Interface["db"]) =>
  db.run(sql`CREATE TABLE IF NOT EXISTS read_probe (id INTEGER PRIMARY KEY, value TEXT)`).pipe(Effect.orDie)

test("read sees a committed write", async () => {
  await using tmp = await tmpdir()
  const value = await runScoped(
    Effect.gen(function* () {
      const { db, read } = yield* Database.Service
      yield* createTable(db)
      yield* db.run(sql`INSERT INTO read_probe (value) VALUES ('committed')`).pipe(Effect.orDie)
      return yield* read.all<{ value: string }>(sql`SELECT value FROM read_probe`)
    }),
    tmp.path,
  )
  expect(value).toEqual([{ value: "committed" }])
})

test("read does not see an uncommitted write", async () => {
  await using tmp = await tmpdir()
  const value = await runScoped(
    Effect.gen(function* () {
      const { db, read } = yield* Database.Service
      yield* createTable(db)
      yield* db.run(sql`INSERT INTO read_probe (value) VALUES ('committed')`).pipe(Effect.orDie)

      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const writer = yield* Effect.forkScoped(
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* db.run(sql`INSERT INTO read_probe (value) VALUES ('uncommitted')`).pipe(Effect.orDie)
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* Deferred.await(started)

      const during = yield* read.all<{ value: string }>(sql`SELECT value FROM read_probe ORDER BY id`)
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(writer)
      const after = yield* read.all<{ value: string }>(sql`SELECT value FROM read_probe ORDER BY id`)
      return { during, after }
    }),
    tmp.path,
  )
  expect(value.during).toEqual([{ value: "committed" }])
  expect(value.after).toEqual([{ value: "committed" }, { value: "uncommitted" }])
})

test("read returns immediately while a writer holds a transaction", async () => {
  await using tmp = await tmpdir()
  const elapsed = await runScoped(
    Effect.gen(function* () {
      const { db, read } = yield* Database.Service
      yield* createTable(db)
      yield* db.run(sql`INSERT INTO read_probe (value) VALUES ('committed')`).pipe(Effect.orDie)
      const started = yield* Deferred.make<void>()
      const writer = yield* Effect.forkScoped(
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* db.run(sql`INSERT INTO read_probe (value) VALUES ('held')`).pipe(Effect.orDie)
              yield* Deferred.succeed(started, undefined)
              yield* Effect.sleep("250 millis")
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* Deferred.await(started)
      const began = performance.now()
      const rows = yield* read.all<{ value: string }>(sql`SELECT value FROM read_probe ORDER BY id`)
      const took = performance.now() - began
      yield* Fiber.join(writer)
      expect(rows).toEqual([{ value: "committed" }])
      return took
    }),
    tmp.path,
  )
  // The writer holds its transaction for 250 ms; a read queued behind it would take at least that long.
  expect(elapsed).toBeLessThan(125)
})

test("read connection closes with the database scope", async () => {
  await using tmp = await tmpdir()
  const read = await Effect.gen(function* () {
    const database = yield* Layer.build(fileDatabase(tmp.path))
    const service = Context.get(database, Database.Service)
    yield* service.read.all(sql`SELECT 1`)
    return service.read
  }).pipe(Effect.scoped, Effect.runPromise)

  const exit = await Effect.runPromise(Effect.exit(read.all(sql`SELECT 1`)))
  expect(Exit.isFailure(exit)).toBe(true)
})

test("in-memory databases keep using the primary connection for reads", async () => {
  const same = await Effect.gen(function* () {
    const { db, read } = yield* Database.Service
    return db === read
  }).pipe(
    Effect.scoped,
    Effect.provide(Database.layer().pipe(Layer.provide(Layer.succeed(Global.Service, Global.make())))),
    Effect.runPromise,
  )
  expect(same).toBe(true)
})

test("read sees writes admitted through the synchronous inbox boundary", async () => {
  await using tmp = await tmpdir()
  const stored = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db)
    const inbox = yield* SessionInbox.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const id = SessionMessage.ID.make("msg_read_inbox")
    yield* inbox.admit({
      id,
      sessionID,
      item: { type: "user", payload: { text: "read your writes" }, delivery: "steer" },
    })
    yield* bus.publish(SessionEvent.InboxDelivered, { sessionID, inboxID: id })
    return yield* store.message(id)
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(stored?.message.type).toBe("user")
})

test("session list returns immediately while a writer holds a transaction", async () => {
  await using tmp = await tmpdir()
  const result = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db, sessionID, "before held writer")
    const store = yield* SessionStore.Service
    const started = yield* Deferred.make<void>()
    const writer = yield* Effect.forkScoped(
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db.update(SessionTable).set({ title: "held writer" }).run().pipe(Effect.orDie)
            yield* Deferred.succeed(started, undefined)
            yield* Effect.sleep("250 millis")
          }),
        )
        .pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    const began = performance.now()
    const list = yield* store.list({ project: Project.ID.global, limit: 10 })
    const took = performance.now() - began
    yield* Fiber.join(writer)
    return { list, took }
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(result.list).toHaveLength(1)
  // The held write is invisible and must not queue the read behind it.
  expect(result.list[0]?.title).toBe("before held writer")
  expect(result.took).toBeLessThan(125)
})

test("session list sees a committed rename", async () => {
  await using tmp = await tmpdir()
  const list = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db, sessionID, "original")
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "renamed" })
    return yield* store.list({ project: Project.ID.global, limit: 10 })
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(list[0]?.title).toBe("renamed")
})

test("listSuspended sees a committed claim and is not blocked by a held writer", async () => {
  await using tmp = await tmpdir()
  const result = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db)
    const store = yield* SessionStore.Service
    yield* store.claim(sessionID)
    const committed = yield* store.listSuspended()

    const started = yield* Deferred.make<void>()
    const writer = yield* Effect.forkScoped(
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db.update(SessionTable).set({ title: "held writer" }).run().pipe(Effect.orDie)
            yield* Deferred.succeed(started, undefined)
            yield* Effect.sleep("250 millis")
          }),
        )
        .pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    const began = performance.now()
    const during = yield* store.listSuspended()
    const took = performance.now() - began
    yield* Fiber.join(writer)
    return { committed, during, took }
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(result.committed).toEqual([sessionID])
  expect(result.during).toEqual([sessionID])
  expect(result.took).toBeLessThan(125)
})

test("session get returns immediately while a writer holds a transaction", async () => {
  await using tmp = await tmpdir()
  const result = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db, sessionID, "before held writer")
    const store = yield* SessionStore.Service
    const started = yield* Deferred.make<void>()
    const writer = yield* Effect.forkScoped(
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db.update(SessionTable).set({ title: "held writer" }).run().pipe(Effect.orDie)
            yield* Deferred.succeed(started, undefined)
            yield* Effect.sleep("250 millis")
          }),
        )
        .pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    const began = performance.now()
    const session = yield* store.get(sessionID)
    const took = performance.now() - began
    yield* Fiber.join(writer)
    return { session, took }
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(result.session?.title).toBe("before held writer")
  expect(result.took).toBeLessThan(125)
})

test("session get sees a committed rename", async () => {
  await using tmp = await tmpdir()
  const session = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db, sessionID, "original")
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    yield* bus.publish(SessionEvent.Renamed, { sessionID, title: "renamed" })
    return yield* store.get(sessionID)
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(session?.title).toBe("renamed")
})

test("lastAssistantAfter returns immediately while a writer holds a transaction", async () => {
  await using tmp = await tmpdir()
  const result = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db)
    yield* seedAssistant(db)
    const store = yield* SessionStore.Service
    const started = yield* Deferred.make<void>()
    const writer = yield* Effect.forkScoped(
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* db.update(SessionTable).set({ title: "held writer" }).run().pipe(Effect.orDie)
            yield* Deferred.succeed(started, undefined)
            yield* Effect.sleep("250 millis")
          }),
        )
        .pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    const began = performance.now()
    const assistant = yield* store.lastAssistantAfter({ sessionID })
    const took = performance.now() - began
    yield* Fiber.join(writer)
    return { assistant, took }
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  const content = result.assistant?.content as ReadonlyArray<{ type: string; text?: string }> | undefined
  expect(content?.some((part) => part.type === "text" && part.text === "committed assistant")).toBe(true)
  expect(result.took).toBeLessThan(125)
})

test("lastAssistantAfter sees a committed assistant message", async () => {
  await using tmp = await tmpdir()
  const assistant = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* seedSession(db)
    const store = yield* SessionStore.Service
    const before = yield* store.lastAssistantAfter({ sessionID })
    yield* seedAssistant(db)
    const after = yield* store.lastAssistantAfter({ sessionID })
    return { before, after }
  }).pipe(Effect.scoped, Effect.provide(storeLayer(tmp.path)), Effect.runPromise)
  expect(assistant.before).toBeUndefined()
  expect(assistant.after).toBeDefined()
})
