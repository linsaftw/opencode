// Scoped probe for read latency while a writer holds a transaction, on a real file-backed
// WAL database (not `:memory:`, where each connection would be a separate database).
//
// Each scenario measures one real read path (`SessionStore.context`, `.messages`, `.message`,
// and `SessionSearch.search`) while a competing fiber holds `BEGIN IMMEDIATE` for 25 ms.
// It runs twice: `before` forces `Database.read` back onto the primary connection, reproducing
// the single-connection queueing the in-memory probe documents; `after` uses the dedicated
// read-only connection. `readersBlocked` counts reads that waited more than half the hold,
// which is the queueing this change removes. Self-contained and deterministic like the
// existing write-contention probe.
import { expect, test } from "bun:test"
import path from "path"
import { sql } from "drizzle-orm"
import { Deferred, Effect, Fiber, Layer, type Scope } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionSearch } from "@opencode/core/session/search"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tmpdir } from "../../fixture/tmpdir"

const directory = AbsolutePath.make("/project")
const SEED = 0x5eed_1234
const BATCH = 500
const MESSAGES = 1_500
const LIST_SESSIONS = 40
const CONTENTION_MS = 25
const WARMUP = 1
const ITERATIONS = 7
const sessionID = Session.ID.make("ses_read_bench")
const knownMessageID = SessionMessage.ID.make(`msg_read_bench_${String(MESSAGES - 1).padStart(7, "0")}`)

const percentile = (samples: ReadonlyArray<number>, fraction: number) => {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((left, right) => left - right)
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)].toFixed(3))
}

const tempGlobal = (directory: string) =>
  Global.node.replace(
    Global.layerWith({
      data: directory,
      cache: directory,
      config: directory,
      state: directory,
      tmp: directory,
      bin: directory,
      log: directory,
      repos: directory,
    }),
  )

const fileDatabase = (file: string, directory: string) =>
  Database.layer({ path: file }).pipe(
    Layer.provide(
      Layer.succeed(
        Global.Service,
        Global.make({ data: directory, cache: directory, config: directory, state: directory, tmp: directory }),
      ),
    ),
  )

/** The architecture before the read connection: reads share the writer's single connection. */
const singleConnection = (file: string, directory: string) =>
  Layer.effect(
    Database.Service,
    Effect.map(Database.Service, (real) => Database.Service.of({ db: real.db, read: real.db })),
  ).pipe(Layer.provide(fileDatabase(file, directory)))

const buildLayer = (file: string, directory: string, before: boolean) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionInbox.node,
      SessionStore.node,
      SessionSearch.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      tempGlobal(directory),
      before
        ? Database.node.replace(singleConnection(file, directory))
        : Database.node.replace(Database.configured({ path: file })),
    ],
  )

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
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        slug: "read-bench",
        directory,
        title: "Read bench",
        version: "test",
      })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values(
        Array.from({ length: LIST_SESSIONS }, (_, index) => ({
          id: Session.ID.make(`ses_read_bench_list_${String(index).padStart(7, "0")}`),
          project_id: Project.ID.global,
          slug: `read-bench-list-${index}`,
          directory,
          title: `Read bench list ${index}`,
          version: "test",
        })),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const now = Date.now()
    for (let start = 0; start < MESSAGES; start += BATCH) {
      const end = Math.min(MESSAGES, start + BATCH)
      const rows = Array.from(
        { length: end - start },
        (_, offset) =>
          `('${knownMessageIDFor(start + offset)}', '${sessionID}', 'user', ${start + offset + 20_000}, ${now}, ${now}, ` +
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
    yield* db
      .run(
        sql.raw(
          `INSERT OR IGNORE INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ` +
            `('msg_read_bench_assistant', '${sessionID}', 'assistant', 900000, 1000, 1000, ` +
            `'{"agent":"build","model":{"id":"model","providerID":"provider"},"content":[{"type":"text","text":"seed result"}],"time":{"created":1000,"completed":2000}}')`,
        ),
      )
      .pipe(Effect.orDie)
  })

const knownMessageIDFor = (index: number) =>
  `msg_read_bench_${String(index).padStart(7, "0")}`

/**
 * Fork a writer that holds `BEGIN IMMEDIATE` for CONTENTION_MS, then time only the measured
 * read effect. Joining the writer afterwards keeps the hold window closed before the next run.
 */
const withContention = <A, E, R>(
  db: Database.Interface["db"],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<{ readonly value: A; readonly readMs: number }, E, R | Scope.Scope> =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const writer = yield* Effect.forkScoped({ startImmediately: true })(
      db
        .transaction(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* Effect.sleep(`${CONTENTION_MS} millis`)
          }),
        )
        .pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    const began = performance.now()
    const value = yield* effect
    const readMs = performance.now() - began
    yield* Fiber.join(writer)
    return { value, readMs }
  })

interface Scenario<A> {
  readonly name: string
  /** False for reads that must stay on the writer connection because a caller reads inside a write transaction. */
  readonly improves: boolean
  readonly run: () => Effect.Effect<A, never, Database.Service | SessionStore.Service | SessionSearch.Service>
  readonly verify: (value: A) => void
}

const benchmark = <A>(connection: "before" | "after", scenario: Scenario<A>) =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    for (let index = -WARMUP; index < 0; index++) yield* withContention(db, scenario.run())
    const waits: number[] = []
    let readersBlocked = 0
    for (let index = 0; index < ITERATIONS; index++) {
      const result = yield* withContention(db, scenario.run())
      waits.push(result.readMs)
      if (result.readMs > CONTENTION_MS / 2) readersBlocked += 1
      scenario.verify(result.value)
    }
    const output = {
      connection,
      scenario: scenario.name,
      improves: scenario.improves,
      seed: SEED,
      count: ITERATIONS,
      warmup: WARMUP,
      contentionMs: CONTENTION_MS,
      writerTransactions: ITERATIONS,
      readersBlocked,
      medianReadMs: percentile(waits, 0.5),
      p95ReadMs: percentile(waits, 0.95),
    }
    console.log(JSON.stringify(output))
    return output
  })

const scenarios = (): ReadonlyArray<Scenario<unknown>> => [
  {
    name: "session-get",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        return yield* store.get(sessionID)
      }).pipe(Effect.orDie),
    verify: (value) => expect(value).toBeDefined(),
  },
  {
    name: "session-last-assistant",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        return yield* store.lastAssistantAfter({ sessionID })
      }).pipe(Effect.orDie),
    verify: (value) => {
      const message = value as { content?: ReadonlyArray<{ type: string; text?: string }> } | undefined
      expect(message?.content?.some((part) => part.type === "text" && part.text === "seed result")).toBe(true)
    },
  },
  {
    name: "session-list",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        return yield* store.list({ project: Project.ID.global, limit: 20 })
      }).pipe(Effect.orDie),
    verify: (value) => expect((value as ReadonlyArray<unknown>).length).toBe(20),
  },
  {
    name: "session-context",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        return yield* store.context(sessionID)
      }).pipe(Effect.orDie),
    verify: (value) => expect((value as ReadonlyArray<unknown>).length).toBe(MESSAGES + 1),
  },
  {
    name: "session-messages",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        return yield* store.messages({ sessionID, limit: 50, order: "desc" })
      }).pipe(Effect.orDie),
    verify: (value) => expect((value as ReadonlyArray<unknown>).length).toBe(50),
  },
  {
    name: "session-message",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const store = yield* SessionStore.Service
        return yield* store.message(knownMessageID)
      }).pipe(Effect.orDie),
    verify: (value) => expect(value).toBeDefined(),
  },
  {
    name: "session-search",
    improves: true,
    run: () =>
      Effect.gen(function* () {
        const search = yield* SessionSearch.Service
        return yield* search.search({ projectID: Project.ID.global, limit: 20 })
      }).pipe(Effect.orDie),
    verify: (value) =>
      expect((value as { sessions?: ReadonlyArray<unknown> }).sessions?.length ?? 0).toBe(20),
  },
]

const measure = (file: string, directory: string, before: boolean) => (connection: "before" | "after") =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* seed(db)
    const results = []
    for (const scenario of scenarios()) results.push(yield* benchmark(connection, scenario))
    return results
  }).pipe(Effect.scoped, Effect.provide(buildLayer(file, directory, before)), Effect.runPromise)

test(
  "read paths stay fast while a writer holds a 25 ms transaction",
  async () => {
    await using tmp = await tmpdir()
    const before = await measure(path.join(tmp.path, "before.db"), tmp.path, true)("before")
    const after = await measure(path.join(tmp.path, "after.db"), tmp.path, false)("after")

    const beforeByName = new Map(before.map((result) => [result.scenario, result]))
    for (const result of after) {
      const baseline = beforeByName.get(result.scenario)!
      if (!result.improves) {
        // get/lastAssistantAfter stay on the writer because settlement reads inside a write transaction.
        console.log(JSON.stringify({ scenario: result.scenario, decision: "writer", beforeMs: baseline.medianReadMs, afterMs: result.medianReadMs }))
        continue
      }
      // Every moved read must be at least 50% faster than the single-connection baseline.
      expect(result.medianReadMs).toBeLessThanOrEqual(baseline.medianReadMs * 0.5)
    }
  },
  120_000,
)
