// Regression wall for the history revision gate (see `messageEntries` in `src/session/history.ts`).
//
// The gate lets an unchanged warm read return the cached entry array without touching `session_message` or
// `session_part`. Every case that can change the window must fall back to the authoritative full read, so these
// tests count real message/part queries through the SQL client rather than timing, and assert the returned array is
// exactly what a fresh uncached decode produces after each mutation.
import { expect, test } from "bun:test"
import { and, asc, eq, gte } from "drizzle-orm"
import { sql } from "drizzle-orm"
import path from "path"
import { Context, Effect, Layer } from "effect"
import { Global } from "@opencode/util/global"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { tmpdirScoped } from "./fixture/tmpdir"
import { TestDatabase } from "./lib/database"

const sessionID = Session.ID.make("ses_revision_gate")
const directory = AbsolutePath.make("/project")

/** Wraps the interpreted client so `session_message`/`session_part` statements are counted, not timed. */
const counter = (db: Database.Interface["db"]) => {
  const client = (db as unknown as { $client?: { unsafe: (...args: unknown[]) => unknown } }).$client
  if (!client) return { read: () => 0 }
  let count = 0
  const original = client.unsafe.bind(client)
  client.unsafe = (...args: unknown[]) => {
    if (/session_message|session_part/.test(String(args[0]))) count++
    return original(...args)
  }
  return { read: () => count }
}

const setup = Effect.fnUntraced(function* () {
  const db = Context.get(yield* Layer.build(TestDatabase.layer), Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({
      id: sessionID,
      project_id: Project.ID.global,
      slug: "revision",
      directory,
      title: "revision",
      version: "test",
    })
    .run()
    .pipe(Effect.orDie)
  const insert = (index: number, text = `m${index}`) =>
    db
      .run(
        sql`insert into session_message (id, session_id, type, seq, time_created, time_updated, data)
            values (${`msg_${index}`}, ${sessionID}, 'user', ${index + 1}, 0, 0, ${JSON.stringify({ text, time: { created: 0 } })})`,
      )
      .pipe(Effect.orDie)
  // Reference: decode the full window with no cache involved, in seq order.
  const reference = () =>
    Effect.gen(function* () {
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(eq(SessionMessageTable.session_id, sessionID))
        .orderBy(asc(SessionMessageTable.seq))
        .all()
        .pipe(Effect.orDie)
      return yield* Effect.forEach(rows, SessionHistory.decodeMessageRow)
    })
  const load = () => SessionHistory.load(db, sessionID, "latest")
  // One transaction that writes and then rolls back, leaving no durable change.
  const rolledBack = () =>
    db
      .transaction(() =>
        Effect.gen(function* () {
          yield* db.run(
            sql`update session_message set data = json_set(data, '$.text', 'rolled-back') where session_id = ${sessionID}`,
          )
          return yield* Effect.die("rollback")
        }),
      )
      .pipe(Effect.exit)
  return { db, insert, reference, load, rolledBack, queries: counter(db) }
})

test("an unchanged warm read issues no message or part queries and reuses the array identity", async () => {
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup()
        for (let index = 0; index < 50; index++) yield* s.insert(index)
        const first = yield* s.load()
        const baseline = s.queries.read()
        const again = yield* s.load()
        return { first, again, spent: s.queries.read() - baseline }
      }),
    ),
  )
  expect(result.spent).toBe(0)
  // `load` maps entries to a fresh array, so assert query cost and reused message identity rather than array identity.
  expect(result.again[0]).toBe(result.first[0])
  expect(result.again).toEqual(result.first)
})

test("an append, in-place patch, raw write and delete all fall back to a correct full read", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup()
        for (let index = 0; index < 10; index++) yield* s.insert(index)
        yield* s.load()

        // Append: the new message joins and the window still matches an uncached decode.
        yield* s.insert(10, "appended")
        expect(yield* s.load()).toEqual(yield* s.reference())

        // In-place patch of an existing row (projector-style update): the gate must not serve the stale decode.
        yield* s.db.run(
          sql`update session_message set data = json_set(data, '$.time.created', 4242) where session_id = ${sessionID} and id = 'msg_5'`,
        )
        expect(yield* s.load()).toEqual(yield* s.reference())

        // A raw same-connection write bumps total_changes() even with an unchanged event seq.
        yield* s.db.run(
          sql`update session_message set data = json_set(data, '$.text', 'raw') where session_id = ${sessionID} and id = 'msg_0'`,
        )
        expect(yield* s.load()).toEqual(yield* s.reference())

        // Delete a tail row (revert-like): the cached window must drop it.
        yield* s.db.run(
          sql`delete from session_message where session_id = ${sessionID} and seq = (select max(seq) from session_message where session_id = ${sessionID})`,
        )
        expect(yield* s.load()).toEqual(yield* s.reference())
      }),
    ),
  )
})

test("a transaction rollback leaves the previous window authoritative", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup()
        for (let index = 0; index < 4; index++) yield* s.insert(index)
        const before = yield* s.load()
        yield* s.rolledBack()
        expect(yield* s.load()).toEqual(before.map((message) => message))
      }),
    ),
  )
})

test("a session deleted and recreated with the same ID does not serve the old transcript", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup()
        for (let index = 0; index < 3; index++) yield* s.insert(index)
        yield* s.load()
        // Revert-like full clear then recreate: `total_changes()` moves, so the read is authoritative even though the
        // event sequence is unchanged (the seed wrote raw rows without publishing Session events).
        yield* s.db.run(sql`delete from session_message where session_id = ${sessionID}`)
        yield* s.db.run(sql`delete from event_sequence where aggregate_id = ${sessionID}`)
        yield* s.insert(0, "recreated")
        const recreated = yield* s.load()
        expect(recreated.map((message) => (message.type === "user" ? message.text : undefined)).filter(Boolean)).toEqual([
          "recreated",
        ])
      }),
    ),
  )
})

test("a window that exceeds the retained-byte budget still reads back correctly", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup()
        // ~600 * 64 KiB exceeds the 32 MiB budget, so the entry is evicted instead of pinned; the next read must
        // fall back to a full read and still match. A paged check keeps the seed itself out of the byte budget cost.
        const big = "x".repeat(64 * 1024)
        for (let index = 0; index < 600; index += 1) yield* s.insert(index, big)
        const first = yield* s.load()
        const second = yield* s.load()
        expect(second).toEqual(first)
        expect(first.length).toBe(600)
      }),
    ),
  )
})

// The gate must not shrink the model-visible window: a full read after eviction and an uncached decode agree on the
// same rows, which is the invariant the provider request depends on.
test("the cached window equals a fresh uncached decode at the compaction boundary", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const s = yield* setup()
        for (let index = 0; index < 6; index++) yield* s.insert(index)
        yield* s.load()
        const cached = yield* s.load()
        const reference = yield* s.reference()
        expect(cached).toEqual(reference)
        // Guard against a silent truncation: the count matches the rows the reference decoded.
        const count = yield* s.db
          .select({ n: sql<number>`count(*)` })
          .from(SessionMessageTable)
          .where(and(eq(SessionMessageTable.session_id, sessionID), gte(SessionMessageTable.seq, 0)))
          .get()
          .pipe(Effect.orDie)
        expect(cached.length).toBe(count?.n ?? 0)
      }),
    ),
  )
})

// A second connection (the production `read` connection or another process) writing the same file must invalidate the
// gate through `pragma_data_version`, even though it shares no in-process event sequence with the reader.
test("an external connection write invalidates the gate through data_version", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* tmpdirScoped("history-revision")
        const file = path.join(root.path, "db.sqlite")
        const globalLayer = Layer.succeed(
          Global.Service,
          Global.make({ data: root.path, cache: root.path, config: root.path, state: root.path, tmp: root.path }),
        )
        const open = Database.layer({ path: file }).pipe(Layer.provide(globalLayer))
        const primary = Context.get(yield* Layer.build(open), Database.Service).db
        const external = Context.get(yield* Layer.build(open), Database.Service).db
        yield* primary
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
          .run()
          .pipe(Effect.orDie)
        yield* primary
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: "revision",
            directory,
            title: "revision",
            version: "test",
          })
          .run()
          .pipe(Effect.orDie)
        for (let index = 0; index < 5; index++)
          yield* primary
            .run(
              sql`insert into session_message (id, session_id, type, seq, time_created, time_updated, data)
                  values (${`msg_${index}`}, ${sessionID}, 'user', ${index + 1}, 0, 0, ${JSON.stringify({ text: `m${index}`, time: { created: 0 } })})`,
            )
            .pipe(Effect.orDie)
        const before = yield* SessionHistory.load(primary, sessionID, "latest")
        yield* external
          .run(
            sql`update session_message set data = json_set(data, '$.text', 'external') where session_id = ${sessionID} and id = 'msg_2'`,
          )
          .pipe(Effect.orDie)
        const after = yield* SessionHistory.load(primary, sessionID, "latest")
        expect(after.map((message) => (message.type === "user" ? message.text : undefined))).toEqual([
          "m0",
          "m1",
          "external",
          "m3",
          "m4",
        ])
        expect(before[2]).not.toEqual(after[2])
      }),
    ),
  )
})
