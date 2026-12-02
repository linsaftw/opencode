import { sql } from "drizzle-orm"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionTable } from "@opencode/core/session/sql"

/** Real in-memory SQLite rows written through drizzle, batched like the existing perf-session-search-rebuild probe. */
export const directory = AbsolutePath.make("/project")
export const longSessionID = Session.ID.make("ses_scoped_long")
export const pad = (value: number) => String(value).padStart(7, "0")
const Batch = 500

export const sessionID = (index: number) =>
  index === 0 ? longSessionID : Session.ID.make(`ses_scoped_${pad(index)}`)
export const messageID = (index: number) => SessionMessage.ID.make(`msg_scoped_${pad(index)}`)

/** Seeds `sessions` session rows, each with `messagesPerSession` user messages, for list-path probes. */
export const seedSessionList = (
  db: Database.Interface["db"],
  options: { readonly sessions?: number; readonly messagesPerSession?: number } = {},
) =>
  Effect.gen(function* () {
    const sessions = Math.max(1, options.sessions ?? 100)
    const messagesPerSession = options.messagesPerSession ?? 50
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values(
        Array.from({ length: sessions }, (_, index) => ({
          id: Session.ID.make(`ses_list_${pad(index)}`),
          project_id: Project.ID.global,
          slug: `list-${index}`,
          directory,
          title: `List benchmark session ${index}`,
          version: "test",
        })),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const now = Date.now()
    const rows: string[] = []
    for (let session = 0; session < sessions; session++) {
      const id = `ses_list_${pad(session)}`
      for (let message = 0; message < messagesPerSession; message++) {
        rows.push(
          `('msg_list_${pad(session)}_${pad(message)}', '${id}', 'user', ${message + 20_000}, ${now}, ${now}, ` +
            `'{"text":"list seed ${message}","time":{"created":${now}}}')`,
        )
      }
    }
    for (let start = 0; start < rows.length; start += Batch) {
      yield* db
        .run(
          sql.raw(
            `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows
              .slice(start, start + Batch)
              .join(", ")}`,
          ),
        )
        .pipe(Effect.orDie)
    }
  })

export const seed = (
  db: Database.Interface["db"],
  options: { readonly messages?: number; readonly sessions?: number } = {},
) =>
  Effect.gen(function* () {
    const messages = options.messages ?? 10_000
    const sessions = Math.max(1, options.sessions ?? 100)
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values(
        Array.from({ length: sessions }, (_, index) => ({
          id: sessionID(index),
          project_id: Project.ID.global,
          slug: `scoped-${index}`,
          directory,
          title: `Scoped benchmark session ${index} with walrus`,
          version: "test",
        })),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const now = Date.now()
    // Durable events start their aggregate sequence at 1; leave that range free for the measured appends.
    for (let start = 0; start < messages; start += Batch) {
      const end = Math.min(messages, start + Batch)
      const rows: string[] = []
      for (let index = start; index < end; index++) {
        rows.push(
          `('msg_scoped_${pad(index)}', '${longSessionID}', 'user', ${index + 20_000}, ${now}, ${now}, ` +
            `'{"text":"seed ${index} walrus","time":{"created":${now}}}')`,
        )
      }
      yield* db
        .run(
          sql.raw(
            `INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`,
          ),
        )
        .pipe(Effect.orDie)
    }
  })
