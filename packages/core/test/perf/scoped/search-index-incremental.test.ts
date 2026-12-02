// Scoped perf probe: the incremental session-search index update performed by the FTS triggers when one
// user message is appended to a long session. Real in-memory bun:sqlite through the same
// Database.Interface["db"] adapter the search-index layer uses; the FTS tables, view and triggers come
// from the real SessionSearchIndex.ensure(). The index is left empty: the probe isolates the per-append
// trigger cost, and each append is verified by searching for its unique token.
import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { SQLiteDialect } from "drizzle-orm/sqlite-core/dialect"
import type { SQL } from "drizzle-orm"
import { SessionSearchIndex } from "@opencode/core/session/search-index"
import { benchmark, budget } from "./benchmark"

const Messages = 10_000
const Sessions = 100
const Batch = 500
const Long = "ses_incremental_long"
const pad = (value: number) => String(value).padStart(7, "0")
const suffix = (index: number) => (index < 0 ? `w${-index}` : String(index))

const base = `
  CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT);
  CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL,
    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL);
  CREATE TABLE session_part (message_id TEXT NOT NULL, session_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL,
    call_id TEXT, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (message_id, ordinal));
`

const dialect = new SQLiteDialect()
const toQuery = (query: string | SQL) => {
  if (typeof query === "string") return { sql: query, params: [] as Array<unknown> }
  return dialect.sqlToQuery(query)
}

// The index keeps its build state in the KV table through the drizzle builder. A fresh probe has no
// state, so reads resolve to nothing and writes are dropped; the DDL and triggers under test are unaffected.
const kvStub = (): any => {
  const chain: any = new Proxy(() => chain, {
    get: (_, key) => (key === "get" || key === "run" ? () => Effect.succeed(undefined) : () => chain),
  })
  return chain
}

const open = () => {
  const raw = new Database(":memory:")
  raw.exec(base)
  const db = {
    select: kvStub,
    insert: kvStub,
    run: (query: string | SQL) =>
      Effect.sync(() => {
        const q = toQuery(query)
        raw.query(q.sql).run(...(q.params as Array<string>))
      }),
    all: (query: string | SQL) =>
      Effect.sync(() => {
        const q = toQuery(query)
        return raw.query(q.sql).all(...(q.params as Array<string>))
      }),
    get: (query: string | SQL) =>
      Effect.sync(() => {
        const q = toQuery(query)
        return raw.query(q.sql).get(...(q.params as Array<string>))
      }),
    transaction: <A, E>(effect: () => Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => raw.exec("BEGIN IMMEDIATE")),
        () => effect(),
        () => Effect.sync(() => raw.exec("COMMIT")),
      ),
  }
  return { raw, db }
}

// Seeded before the triggers exist, so setup stays cheap. The append then runs the real trigger path.
const seed = (raw: Database) => {
  const session = raw.query("INSERT INTO session_v2 (id, title) VALUES (?, ?)")
  const sessions = raw.transaction(() => {
    for (let index = 0; index < Sessions; index++) {
      const id = index === 0 ? Long : `ses_incremental_${pad(index)}`
      session.run(id, `Incremental benchmark session ${index} with walrus`)
    }
  })
  sessions()
  const now = Date.now()
  for (let start = 0; start < Messages; start += Batch) {
    const end = Math.min(Messages, start + Batch)
    const rows: string[] = []
    for (let index = start; index < end; index++) {
      rows.push(
        `('msg_seed_${pad(index)}', '${Long}', 'user', ${index + 20_000}, ${now}, ${now}, ` +
          `'{"text":"seed ${index} walrus","time":{"created":${now}}}')`,
      )
    }
    raw.exec(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`)
  }
}

type Db = Parameters<typeof SessionSearchIndex.ensure>[0]

test(
  "incremental search index update after one message append to a long session",
  async () => {
    const { raw, db } = open()
    seed(raw)
    const ensured = await Effect.runPromise(SessionSearchIndex.ensure(db as unknown as Db))
    expect(ensured.status).toBe("ready")

    const insert = raw.query(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, 0, 0, ?)",
    )
    const hits = raw.query(
      "SELECT d.source_id AS id FROM session_search AS s JOIN session_search_document AS d ON d.id = s.rowid WHERE session_search MATCH ?",
    )

    await Effect.runPromise(
      // Measured 2026-12-02: median 0.072 ms (p95 0.135). Budget ~3x median.
      benchmark("session-search-index-incremental-append-10k", {
        iterations: 15,
        warmup: 3,
        run: (index) =>
          Effect.sync(() => {
            const id = `msg_append_${suffix(index)}`
            const token = `zephyr${suffix(index)}`
            insert.run(id, Long, "user", 100_000 + index, JSON.stringify({ text: `${token} incremental probe` }))
            return { id, rows: hits.all(token) as Array<{ id: string }> }
          }),
        verify: ({ id, rows }) => {
          expect(rows).toHaveLength(1)
          expect(rows[0]?.id).toBe(id)
        },
      }).pipe(Effect.tap((result) => Effect.sync(() => budget(result, { medianWallMs: 0.2, p95WallMs: 0.6 })))),
    )
    raw.close()
  },
  120_000,
)
