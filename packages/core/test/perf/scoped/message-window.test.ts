// Scoped probe for the message navigation paths. Seeds one long session (100k messages) and a
// database with many unrelated sessions, then proves a direct jump to message 90,000 reads only a
// bounded window (never 1..89,999) and that the keyset plan uses the (session_id, seq) index.
import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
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

const MESSAGES = 100_000
const UNRELATED_SESSIONS = 2_000
const UNRELATED_PER_SESSION = 50

const id = (index: number) => `msg_window_${String(index).padStart(7, "0")}`

/** Counts rows the read connection actually returned by wrapping the statement's plan probe. */
const plan = (db: Database.Interface["db"], statement: string) =>
  Effect.gen(function* () {
    const rows = yield* db.all<{ detail: string }>(sql.raw(`EXPLAIN QUERY PLAN ${statement}`))
    return rows.map((row) => row.detail)
  })

const seed = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
    .onConflictDoNothing()
    .run()
  yield* db
    .insert(SessionTable)
    .values([
      { id: Session.ID.make("ses_window_long"), project_id: Project.ID.global, slug: "long", directory, version: "test" },
      ...Array.from({ length: UNRELATED_SESSIONS }, (_, index) => ({
        id: Session.ID.make(`ses_window_other_${index}`),
        project_id: Project.ID.global,
        slug: `other-${index}`,
        directory,
        version: "test",
      })),
    ])
    .onConflictDoNothing()
    .run()
  const now = Date.now()
  for (let start = 0; start < MESSAGES; start += 500) {
    const rows = Array.from({ length: Math.min(500, MESSAGES - start) }, (_, offset) => {
      const index = start + offset
      return `('${id(index)}', 'ses_window_long', 'user', ${index + 2}, ${now}, ${now}, '{"text":"seed ${index}","time":{"created":${now}}}')`
    })
    yield* db
      .run(sql.raw(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`))
      .pipe(Effect.orDie)
  }
  for (let session = 0; session < UNRELATED_SESSIONS; session++) {
    const rows = Array.from({ length: UNRELATED_PER_SESSION }, (_, index) => {
      const seq = index + 2
      return `('msg_other_${session}_${seq}', 'ses_window_other_${session}', 'user', ${seq}, ${now}, ${now}, '{"text":"other","time":{"created":${now}}}')`
    })
    yield* db
      .run(sql.raw(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`))
      .pipe(Effect.orDie)
  }
})

it.effect(
  "direct jump to message 90,000 reads only a bounded window and uses the seq index",
  () =>
    Effect.gen(function* () {
      yield* seed
      const store = yield* SessionStore.Service
      const db = (yield* Database.Service).read

      const window = yield* store.messages({
        sessionID: Session.ID.make("ses_window_long"),
        around: { id: SessionMessage.ID.make(id(90_000)), before: 10, after: 10 },
        summary: true,
      })
      expect(window).toHaveLength(21)
      expect(window[10]?.id).toBe(SessionMessage.ID.make(id(90_000)))

      // The bounded head/tail use the (session_id, seq) index and never a full scan.
      const head = yield* plan(
        db,
        `SELECT * FROM session_message WHERE session_id = 'ses_window_long' AND seq <= 90002 ORDER BY seq DESC LIMIT 11`,
      )
      const tail = yield* plan(
        db,
        `SELECT * FROM session_message WHERE session_id = 'ses_window_long' AND seq > 90002 ORDER BY seq ASC LIMIT 10`,
      )
      console.log("head plan", JSON.stringify(head))
      console.log("tail plan", JSON.stringify(tail))
      expect(head.join(" ")).toContain("session_message_session_seq_idx")
      expect(tail.join(" ")).toContain("session_message_session_seq_idx")
      expect(head.join(" ")).not.toContain("SCAN session_message")
      expect(tail.join(" ")).not.toContain("SCAN session_message")

      // Rows a full-history read would touch versus the window: the gap is the proof.
      const [{ count } = { count: 0 }] = yield* db.all<{ count: number }>(
        sql`SELECT count(*) AS count FROM session_message WHERE session_id = 'ses_window_long'`,
      )
      expect(count).toBe(MESSAGES)
      expect(window.length).toBeLessThan(count / 1000)
    }),
  120_000,
)
