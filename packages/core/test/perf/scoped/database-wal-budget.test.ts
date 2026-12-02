// File-backed WAL database benchmarks with real budget gates.
//
// Every scenario runs against a real SQLite database file in a temp directory
// (`PRAGMA journal_mode = WAL` is applied by `Database.layer` for file paths, see
// `src/database/database.ts`), never `:memory:`, where each connection would be a
// separate database and no cross-connection WAL behaviour exists.
//
// We use the production `Database` service for every connection: `Database.Service`
// exposes `db` (read/write) and `read` (a `query_only` connection over the same
// file), so the "read while a writer is held" scenario exercises the real
// concurrency guarantee rather than a hand-rolled bun:sqlite setup.
//
// Each scenario prints one JSON line from `benchmark()` and asserts a `budget()`.
// Limits are ~3x the median measured on this machine (2026-12-02) and stated in
// the comment above each call. The gate is sized to catch an order-of-magnitude
// regression (lost index, full scan, synchronous write on the read path), not a
// few milliseconds of scheduler drift.
import { expect, test } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { Context, Deferred, Effect, Fiber, Layer, type Scope } from "effect"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionTable } from "@opencode/core/session/sql"
import { benchmark, budget } from "./benchmark"
import { tmpdir } from "../../fixture/tmpdir"

const directory = AbsolutePath.make("/project")
const sessionID = Session.ID.make("ses_wal_budget")
const SEED_MESSAGES = 200
const READ_LIMIT = 50
const BATCH_ROWS = 50
const CONCURRENT_READERS = 8

/** Distinguishes warmup (negative) from measured (non-negative) indices so primary keys never collide. */
const suffix = (index: number) => (index < 0 ? `w${-index}` : String(index))
const messageID = (prefix: string, index: number) => `msg_${prefix}_${suffix(index)}`
/** A `Global` service rooted at the temp directory so `Database.layer` can resolve relative paths. */
const globalLayer = (root: string) =>
  Layer.succeed(Global.Service, Global.make({ data: root, cache: root, config: root, state: root, tmp: root }))

/** The production service over a file path, with WAL applied by the service itself. */
const fileDatabase = (file: string, root: string) =>
  Database.layer({ path: file }).pipe(Layer.provide(globalLayer(root)))

const seed = (db: Database.Interface["db"]) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, slug: "wal-budget", directory, title: "wal budget", version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const now = Date.now()
    for (let start = 0; start < SEED_MESSAGES; start += 50) {
      const end = Math.min(SEED_MESSAGES, start + 50)
      const rows = Array.from(
        { length: end - start },
        (_, offset) =>
          `('${messageID("wal_seed", start + offset)}', '${sessionID}', 'user', ${start + offset + 20_000}, ${now}, ${now}, ` +
          `'{"text":"seed ${start + offset}","time":{"created":${now}}}')`,
      )
      yield* db
        .run(
          sql.raw(
            `INSERT OR IGNORE INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`,
          ),
        )
        .pipe(Effect.orDie)
    }
  })

/** Read one page of messages from the read-only connection. */
const readMessages = (read: Database.Interface["read"], limit: number) =>
  read.all<{ id: string }>(
    sql`SELECT id FROM session_message WHERE session_id = ${sessionID} ORDER BY seq DESC LIMIT ${limit}`,
  )

/**
 * Fork a writer that holds `BEGIN IMMEDIATE` until `release`, run `effect` while the
 * lock is held, then release and join the writer. The writer signals only once it is
 * inside the transaction body, which is after `BEGIN IMMEDIATE` acquired the write
 * lock. Releasing via a Deferred (rather than sleeping a fixed hold) keeps the join
 * outside the read's critical path: the measured span is the read plus a WAL commit,
 * never a fixed hold waiting to expire.
 */
const withHeldWriter = <A, E, R>(
  db: Database.Interface["db"],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const writer = yield* Effect.forkScoped(
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Deferred.await(release)
          }),
        )
        .pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    const value = yield* effect
    yield* Deferred.succeed(release, undefined)
    yield* Fiber.join(writer)
    return value
  })

test(
  "file-backed WAL scenarios stay within their measured budgets",
  async () => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "wal.db")

    const results = await Effect.gen(function* () {
      const { db, read } = yield* Database.Service
      yield* seed(db)
      const collected = []

      // Measured 2026-12-02: median 0.098 ms (p95 0.426). Budget ~3x median.
      const single = yield* benchmark("wal-single-row-write", {
        run: (index) =>
          db
            .run(
              sql.raw(
                `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ` +
                  `('${messageID("wal_single", index)}', '${sessionID}', 'user', ${1_000_000 + index}, ${Date.now()}, ${Date.now()}, '{"text":"single","time":{"created":1}}')`,
              ),
            )
            .pipe(Effect.orDie),
        verify: (_value, index) =>
          expect(messageID("wal_single", index)).toBeTruthy(),
      })
      budget(single, { medianWallMs: 0.3, p95WallMs: 0.8 })

      // Measured 2026-12-02: median 0.801 ms (p95 0.871) for a 50-row transaction. Budget ~3x median.
      const batched = yield* benchmark("wal-batched-write-transaction", {
        run: (index) =>
          db
            .transaction(() =>
              db
                .run(
                  sql.raw(
                    `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${Array.from(
                      { length: BATCH_ROWS },
                      (_, row) =>
                        `('${messageID(`wal_batch_${index}`, row)}', '${sessionID}', 'user', ${2_000_000 + index * 1_000 + row}, ${Date.now()}, ${Date.now()}, '{"text":"batch","time":{"created":1}}')`,
                    ).join(", ")}`,
                  ),
                )
                .pipe(Effect.orDie),
            )
            .pipe(Effect.orDie),
        verify: (_value, index) => expect(messageID(`wal_batch_${index}`, 0)).toBeTruthy(),
      })
      budget(batched, { medianWallMs: 2.4, p95WallMs: 4 })

      // Measured 2026-12-02: median 0.335 ms (p95 0.407) while a writer holds `BEGIN IMMEDIATE`
      // until the read finishes. If the read fell back onto the writer connection it would block
      // on that lock forever (release happens only after the read returns), so a regression hangs
      // to the test timeout rather than merely slowing; the budget still guards the committed path.
      const contendedRead = yield* benchmark("wal-read-while-writer-held", {
        run: () => withHeldWriter(db, readMessages(read, READ_LIMIT)),
        verify: (rows) => expect(rows).toHaveLength(READ_LIMIT),
      })
      budget(contendedRead, { medianWallMs: 1.0, p95WallMs: 2 })

      // Measured 2026-12-02: median 0.708 ms (p95 1.01) for 8 parallel reads. Budget ~3x median.
      const concurrent = yield* benchmark("wal-concurrent-reads", {
        run: () =>
          Effect.forEach(
            Array.from({ length: CONCURRENT_READERS }, () => readMessages(read, READ_LIMIT)),
            (effect) => effect,
            { concurrency: "unbounded" },
          ),
        verify: (pages) => expect(pages).toHaveLength(CONCURRENT_READERS),
      })
      budget(concurrent, { medianWallMs: 2.1, p95WallMs: 4 })

      // Measured 2026-12-02: median 2.66 ms (p95 5.495), dominated by opening a fresh connection
      // and its first cold read over the file (migrations are already applied). Budget ~3x median.
      const coldRead = yield* benchmark("wal-cold-read-after-reopen", {
        run: () =>
          Effect.scoped(
            Effect.gen(function* () {
              const context = yield* Layer.build(fileDatabase(file, tmp.path))
              const reopened = Context.get(context, Database.Service)
              return yield* readMessages(reopened.read, READ_LIMIT)
            }),
          ),
        verify: (rows) => expect(rows).toHaveLength(READ_LIMIT),
      })
      budget(coldRead, { medianWallMs: 8, p95WallMs: 15 })

      collected.push(single, batched, contendedRead, concurrent, coldRead)
      return collected
    }).pipe(Effect.scoped, Effect.provide(fileDatabase(file, tmp.path)), Effect.runPromise)

    expect(results).toHaveLength(5)
  },
  120_000,
)
