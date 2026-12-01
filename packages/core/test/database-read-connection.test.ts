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
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdir } from "./fixture/tmpdir"

const global = (directory: string) => Layer.succeed(Global.Service, Global.make({ data: directory }))

const fileDatabase = (directory: string) =>
  Database.layer({ path: path.join(directory, "read.db") }).pipe(Layer.provide(global(directory)))

const directory = AbsolutePath.make("/project")
const sessionID = Session.ID.make("ses_read_connection")

const runScoped = <A, E>(effect: Effect.Effect<A, E, Database.Service | Scope.Scope>, directory: string) =>
  effect.pipe(Effect.scoped, Effect.provide(fileDatabase(directory)), Effect.runPromise)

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
  const layer = AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, SessionStore.node]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Database.node.replace(Database.configured({ path: path.join(tmp.path, "inbox.db") })),
      Global.node.replace(global(tmp.path)),
    ],
  )
  const stored = await Effect.gen(function* () {
    const { db } = yield* Database.Service
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "read-inbox", directory, title: "read", version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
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
  }).pipe(Effect.scoped, Effect.provide(layer), Effect.runPromise)
  expect(stored?.message.type).toBe("user")
})
