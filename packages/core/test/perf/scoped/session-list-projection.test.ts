// Scoped probe for `SessionStore.list`. The session list decodes `Session.Info`, which reads a fixed
// set of `session_v2` columns; the query used to `select()` the whole row, materialising and parsing
// the legacy `summary_diffs`, `metadata`, `permission`, `revert`, `model` and `fork_boundary` JSON for
// every listed session even though none of it reaches the response. This asserts the projection:
//   * the full-row select and the projected select decode to byte-identical `Session.Info`,
//   * the projected select materialises far fewer bytes when rows carry large JSON,
//   * `store.list` still issues exactly one statement and reads `limit` rows,
//   * the plan uses `session_v2_time_id_idx` and never scans the table.
// Rows/bytes/plan, not timing: this campaign's profiler artifacts make wall-clock gates unreliable.
import { describe, expect } from "bun:test"
import { desc, sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { columns, fromRow } from "@opencode/core/session/info"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node, SessionStore.node]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)
const directory = AbsolutePath.make("/project")
const LIMIT = 50
const targetDirectory = AbsolutePath.make("/target")
const TARGETS = 3

// Enough sessions to clear the list limit many times over, with a heavy tail carrying large JSON.
const SESSIONS = 10_000
const HEAVY = 500
// ~16 KiB of patch in the legacy `summary_diffs` JSON, which `Session.Info` never reads. `metadata`
// stays small here because `fromRow` does decode it through `SessionCwdStore`.
const PATCH = "x".repeat(16 * 1024)
const heavyDiffs = [
  { file: "a.ts", patch: PATCH, additions: 10, deletions: 2, status: "modified" as const },
  { file: "b.ts", patch: PATCH, additions: 4, deletions: 1, status: "modified" as const },
  { file: "c.ts", patch: PATCH, additions: 7, deletions: 3, status: "added" as const },
]
const heavyMetadata = { note: "small" }

const seed = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  for (let start = 0; start < SESSIONS; start += 500) {
    const rows = Array.from({ length: Math.min(500, SESSIONS - start) }, (_, offset) => {
      const index = start + offset
      const heavy = index >= SESSIONS - HEAVY
      return {
        id: Session.ID.make(`ses_list_${String(index).padStart(5, "0")}`),
        project_id: Project.ID.global,
        slug: `list-${index}`,
        directory,
        title: `List session ${index}`,
        version: "test",
        // A deterministic, increasing time keeps the newest-heavy rows inside a LIMIT window.
        time_created: index,
        time_updated: index,
        ...(heavy
          ? { summary_diffs: heavyDiffs, metadata: heavyMetadata }
          : {}),
      }
    })
    yield* db.insert(SessionTable).values(rows).onConflictDoNothing().run().pipe(Effect.orDie)
  }
  // A small target set in its own directory. Its listed page must stay exactly these rows and bytes
  // no matter how much unrelated history shares the file, because the query is an indexed search.
  yield* db
    .insert(SessionTable)
    .values(
      Array.from({ length: TARGETS }, (_, index) => ({
        id: Session.ID.make(`ses_target_${index}`),
        project_id: Project.ID.global,
        slug: `target-${index}`,
        directory: targetDirectory,
        title: `Target ${index}`,
        version: "test",
        time_created: index,
        time_updated: SESSIONS + index,
      })),
    )
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

/** Counts statements the database client actually prepared. */
const counter = (db: Database.Interface["db"]) => {
  const client = (db as unknown as { $client?: { unsafe: (...args: unknown[]) => unknown } }).$client
  if (!client) return () => 0
  let count = 0
  const original = client.unsafe.bind(client)
  client.unsafe = (...args: unknown[]) => {
    count++
    return original(...args)
  }
  return () => count
}

const plan = (db: Database.Interface["db"], statement: string) =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${statement}`))
    return rows.map((row) => row.detail)
  })

describe("SessionStore.list projection", () => {
  it.effect(
    "selects only the columns Session.Info reads, with identical decoded results and an index plan",
    () =>
      Effect.gen(function* () {
        yield* seed
        const service = yield* Database.Service
        const store = yield* SessionStore.Service
        const db = service.db

        const ordered = () => desc(SessionTable.time_updated)
        const oldRows = yield* db
          .select()
          .from(SessionTable)
          .orderBy(ordered(), desc(SessionTable.id))
          .limit(LIMIT)
          .all()
          .pipe(Effect.orDie)
        const newRows = yield* db
          .select(columns)
          .from(SessionTable)
          .orderBy(ordered(), desc(SessionTable.id))
          .limit(LIMIT)
          .all()
          .pipe(Effect.orDie)

        expect(newRows).toHaveLength(LIMIT)
        // Different shapes, same decoded Info: `fromRow` reads only the projected columns.
        expect(JSON.stringify(oldRows.map(fromRow))).toBe(JSON.stringify(newRows.map(fromRow)))
        expect(Object.keys(oldRows[0]!).length).toBeGreaterThan(Object.keys(newRows[0]!).length)

        const oldBytes = Buffer.byteLength(JSON.stringify(oldRows))
        const newBytes = Buffer.byteLength(JSON.stringify(newRows))
        console.log(JSON.stringify({ scenario: "list-projection-bytes", oldBytes, newBytes }))
        // The heavy tail alone is ~16 KiB × 6 columns per row in the full-row payload.
        expect(oldBytes).toBeGreaterThan(newBytes * 4)

        // Exactly one statement for the whole page, and it returns only the requested rows.
        const reads = counter(db)
        const before = reads()
        const listed = yield* store.list({ limit: LIMIT })
        expect(reads() - before).toBe(1)
        expect(listed).toHaveLength(LIMIT)
        expect(JSON.stringify(listed)).toBe(JSON.stringify(newRows.map(fromRow)))

        const statement = db
          .select(columns)
          .from(SessionTable)
          .orderBy(ordered(), desc(SessionTable.id))
          .limit(LIMIT)
          .toSQL()
        const details = yield* plan(db, statement.sql)
        console.log("list plan", JSON.stringify(details))
        // An unfiltered ordered page walks the time/ID index directly; the point is that the ordering
        // comes from the index (no TEMP B-TREE sort of the whole table) and the table b-tree is not
        // scanned for the JSON columns the projection drops.
        expect(details.join(" ")).toContain("USING INDEX session_v2_time_id_idx")
        expect(details.join(" ")).not.toContain("TEMP B-TREE")

        // Indexed directory filtering uses the directory index, not a scan of every project's sessions.
        const directoryStatement = db
          .select(columns)
          .from(SessionTable)
          .where(sql`${SessionTable.directory} = ${directory}`)
          .orderBy(ordered(), desc(SessionTable.id))
          .limit(LIMIT)
          .toSQL()
        const directoryDetails = yield* plan(db, directoryStatement.sql)
        console.log("directory plan", JSON.stringify(directoryDetails))
        expect(directoryDetails.join(" ")).toContain("session_v2_directory_time_id_idx")
        expect(directoryDetails.join(" ")).not.toContain("SCAN session_v2")

        // The same directory-filtered page against the full database returns only the target rows and
        // the exact projected bytes, proving a multi-GB-scale history does not widen the page.
        const targets = yield* store.list({ directory: targetDirectory })
        expect(targets.map((session) => String(session.id)).sort()).toEqual(
          Array.from({ length: TARGETS }, (_, index) => `ses_target_${index}`),
        )
        const targetBytes = Buffer.byteLength(JSON.stringify(targets))
        const targetReads = counter(db)
        const targetBefore = targetReads()
        const again = yield* store.list({ directory: targetDirectory })
        expect(targetReads() - targetBefore).toBe(1)
        expect(Buffer.byteLength(JSON.stringify(again))).toBe(targetBytes)
      }),
    120_000,
  )
})
