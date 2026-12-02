// Scoped probe for database write contention on a real file-backed WAL SQLite database.
//
// Each scenario runs the normal workflow (append, durable event + fold, read, list
// rebuild) while a competing fiber holds `BEGIN IMMEDIATE` for 2ms. Writes go through
// the primary `db` connection, so the held write transaction serializes them until it
// commits: that queueing is the contention this probe reports as wall time. `SessionStore`
// reads use the dedicated `read` connection, which WAL lets proceed beside the writer, so
// the read portion of a mixed workflow does not queue; `database-read-concurrency.test.ts`
// measures that separation directly. A `busyOrLocked` count records whether SQLite itself
// surfaced a lock error instead of the client queueing.
//
// Self-contained on purpose: it does not import fixture.ts, so the scoped suite can
// change it without breaking this probe. Deterministic seed, warmup + measured
// iterations, one JSON line per scenario, scoped teardown. The database file lives in
// a temp directory acquired by the layer and removed when the test scope closes.
import { expect } from "bun:test"
import path from "path"
import { eq, sql } from "drizzle-orm"
import { Cause, Deferred, Effect, Fiber, Exit, Layer, type Scope } from "effect"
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
import { SessionSearch } from "@opencode/core/session/search"
import { SessionStore } from "@opencode/core/session/store"
import { EventTable } from "@opencode/core/event/sql"
import { SessionInboxTable, SessionTable } from "@opencode/core/session/sql"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { budget } from "./benchmark"

// One file-backed WAL database per test scope; the temp directory is released (and
// the file, -wal and -shm removed) when the test's scope closes.
const layer = Layer.unwrap(
  Effect.map(tmpdirScoped(), (tmp) =>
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
        Database.node.replace(Database.configured({ path: path.join(tmp.path, "write-contention.db") })),
        Global.node.replace(
          Global.layerWith({ data: tmp.path, cache: tmp.path, config: tmp.path, state: tmp.path, tmp: tmp.path }),
        ),
      ],
    ),
  ),
)
const it = testEffect(layer)

const directory = AbsolutePath.make("/project")
const SEED = 0x5eed_1234
const BATCH = 500
const CONTENTION_MS = 2
const WARMUP = 2
const ITERATIONS = 9

// Deterministic PRNG so seeded message text and ordering are stable across runs.
const mulberry32 = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

const pad = (value: number) => String(value).padStart(7, "0")
const messageID = (prefix: string, index: number) => SessionMessage.ID.make(`msg_${prefix}_${pad(index)}`)
const suffix = (index: number) => (index < 0 ? `w${-index}` : String(index))

const percentile = (samples: ReadonlyArray<number>, fraction: number) => {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((left, right) => left - right)
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)].toFixed(3))
}

/** Seed one session with `messages` user rows through batched raw inserts. Idempotent. */
const seedSession = (
  db: Database.Interface["db"],
  options: { readonly id: Session.ID; readonly slug: string; readonly messages: number },
) =>
  Effect.gen(function* () {
    yield* db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* db
      .insert(SessionTable)
      .values({ id: options.id, project_id: Project.ID.global, slug: options.slug, directory, title: options.slug, version: "test" })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    const random = mulberry32(SEED)
    const now = Date.now()
    // Durable events start their aggregate sequence at 1; leave that range free for measured appends.
    for (let start = 0; start < options.messages; start += BATCH) {
      const end = Math.min(options.messages, start + BATCH)
      const rows: string[] = []
      for (let index = start; index < end; index++) {
        const salt = Math.floor(random() * 1_000_000)
        rows.push(
          `('msg_${options.slug}_${pad(index)}', '${options.id}', 'user', ${index + 20_000}, ${now}, ${now}, ` +
            `'{"text":"seed ${index} salt ${salt}","time":{"created":${now}}}')`,
        )
      }
      yield* db
        .run(
          sql.raw(
            `INSERT OR IGNORE INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ${rows.join(", ")}`,
          ),
        )
        .pipe(Effect.orDie)
    }
  })

/** Seed `sessions` short sessions under the global project for the list rebuild. Idempotent. */
const seedSessions = (db: Database.Interface["db"], sessions: number) =>
  Effect.gen(function* () {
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
          id: Session.ID.make(`ses_wc_list_${pad(index)}`),
          project_id: Project.ID.global,
          slug: `wc-list-${index}`,
          directory,
          title: `Write contention list session ${index}`,
          version: "test",
        })),
      )
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
  })

interface BenchmarkOptions<A, E, R> {
  readonly scenario: string
  readonly run: (index: number) => Effect.Effect<A, E, R>
  readonly verify?: (value: A, index: number) => void
  /** Regression gate from `budget()`; see the measured baseline comment at each call site. */
  readonly limits?: { readonly medianWallMs?: number; readonly p95WallMs?: number; readonly medianCpuMs?: number }
}

/**
 * Warmup + measured loop. Each measured run owns one competing `BEGIN IMMEDIATE`
 * transaction held for CONTENTION_MS, then performs the workflow effect. Lock
 * errors are counted rather than thrown so a contended run still reports.
 */
const benchmark = <A, E, R>(options: BenchmarkOptions<A, E, R>) =>
  Effect.gen(function* () {
    for (let index = -WARMUP; index < 0; index++) yield* options.run(index).pipe(Effect.asVoid)
    const wall: number[] = []
    const cpu: number[] = []
    let busyOrLocked = 0
    for (let index = 0; index < ITERATIONS; index++) {
      const before = process.cpuUsage()
      const started = performance.now()
      const exit = yield* Effect.exit(options.run(index))
      wall.push(performance.now() - started)
      const used = process.cpuUsage(before)
      cpu.push((used.user + used.system) / 1000)
      if (!Exit.isSuccess(exit)) {
        const text = Cause.prettyErrors(exit.cause).join("\n")
        if (/locked|busy/i.test(text)) {
          busyOrLocked += 1
          continue
        }
        return yield* Effect.failCause(exit.cause)
      }
      options.verify?.(exit.value, index)
    }
    const result = {
      scenario: options.scenario,
      seed: SEED,
      count: ITERATIONS,
      warmup: WARMUP,
      contentionMs: CONTENTION_MS,
      transactions: ITERATIONS,
      busyOrLocked,
      medianWallMs: percentile(wall, 0.5),
      p95WallMs: percentile(wall, 0.95),
      medianCpuMs: percentile(cpu, 0.5),
      p95CpuMs: percentile(cpu, 0.95),
    }
    console.log(JSON.stringify(result))
    // The structural gate: a lost read connection, a blocking writer or a coalesced queue shows up
    // as SQLITE_BUSY rather than as a stable number of milliseconds, so this is the assertion that
    // must never soften. Wall-clock limits below are set against the loaded figure and only catch an
    // order-of-magnitude regression such as a reintroduced full scan.
    expect(result.busyOrLocked).toBe(0)
    expect(result.p95WallMs).toBeLessThan(250)
    if (options.limits) budget(result, options.limits)
    return result
  })

/**
 * Fork a fiber that opens an immediate transaction, signals once it holds the
 * write lock, then holds it for CONTENTION_MS. Runs `effect` while the lock is
 * held and always joins the competitor before returning or propagating a failure.
 */
const withContention = <A, E, R>(
  db: Database.Interface["db"],
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Scope.Scope> =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const competitor = yield* Effect.forkScoped({ startImmediately: true })(
      // BEGIN IMMEDIATE runs before the body, so succeeding here means the
      // competing fiber already holds the write lock. It holds it for CONTENTION_MS.
      db.transaction(() =>
        Effect.gen(function* () {
          yield* Deferred.succeed(started, undefined)
          yield* Effect.sleep(`${CONTENTION_MS} millis`)
        }),
      ).pipe(Effect.orDie),
    )
    yield* Deferred.await(started)
    return yield* effect.pipe(Effect.ensuring(Fiber.join(competitor)))
  })

const longAppendID = Session.ID.make("ses_wc_append")
const longReadID = Session.ID.make("ses_wc_read")
const eventID = Session.ID.make("ses_wc_event")

it.live(
  "append a user message to a 10k-message session under a held write transaction",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seedSession(db, { id: longAppendID, slug: "wc_append", messages: 10_000 })
      const inbox = yield* SessionInbox.Service
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      yield* benchmark({
        scenario: "append-user-message-under-write-contention",
        run: (index) => {
          const id = SessionMessage.ID.make(`msg_wc_append_${suffix(index)}`)
          return withContention(
            db,
            Effect.gen(function* () {
              yield* inbox.admit({
                id,
                sessionID: longAppendID,
                item: { type: "user", payload: { text: `contended append ${suffix(index)}` }, delivery: "steer" },
              })
              yield* bus.publish(SessionEvent.InboxDelivered, { sessionID: longAppendID, inboxID: id })
              return yield* store.message(id)
            }),
          )
        },
        verify: (stored) => {
          const value = stored as { message?: { type?: string } } | undefined
          expect(value).toBeDefined()
          expect(value?.message?.type).toBe("user")
        },
        // Measured 2026-12-02 idle: median 4.745 ms, p95 5.421 ms (file-backed WAL). Under parallel
        // machine load the p95 reached 25.4 ms, so the p95 gate sits well above the loaded figure: it
        // catches an order-of-magnitude regression, not scheduling jitter.
        limits: { medianWallMs: 45, p95WallMs: 120 },
      })
    }),
  120_000,
)

it.live(
  "append one durable event and fold its projection under a held write transaction",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seedSession(db, { id: eventID, slug: "wc_event", messages: 0 })
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      yield* benchmark({
        scenario: "append-durable-event-and-fold-under-write-contention",
        run: (index) => {
          const title = `Contended title ${suffix(index)}`
          return withContention(
            db,
            Effect.gen(function* () {
              yield* bus.publish(SessionEvent.Renamed, { sessionID: eventID, title })
              return yield* store.get(eventID)
            }),
          )
        },
        verify: (session, index) => {
          const value = session as { title?: string } | undefined
          expect(value?.title).toBe(`Contended title ${suffix(index)}`)
        },
        // Measured 2026-12-02 idle: median 3.063 ms, p95 4.019 ms (file-backed WAL). p95 gate keeps
        // order-of-magnitude headroom above the loaded figure.
        limits: { medianWallMs: 40, p95WallMs: 110 },
      })
    }),
  120_000,
)

it.live(
  "read recent and by-id from a 10k-message session while the writer is contended",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seedSession(db, { id: longReadID, slug: "wc_read", messages: 10_000 })
      const store = yield* SessionStore.Service
      const known = messageID("wc_read", 9_999)
      yield* benchmark({
        scenario: "read-recent-and-by-id-under-write-contention",
        run: () =>
          withContention(
            db,
            Effect.gen(function* () {
              const recent = yield* store.messages({ sessionID: longReadID, limit: 50, order: "desc" })
              const byID = yield* store.message(known)
              return { recent, byID }
            }),
          ),
        verify: (value) => {
          const typed = value as { recent: ReadonlyArray<unknown>; byID: unknown }
          expect(typed.recent).toHaveLength(50)
          expect(typed.byID).toBeDefined()
        },
        // Measured 2026-12-02 idle: median 2.313 ms, p95 2.343 ms (file-backed WAL; reads use the
        // dedicated connection so they do not queue). The real assertion here is that reads keep
        // serving beside a held writer at all; the p95 gate only catches a lost read connection.
        limits: { medianWallMs: 30, p95WallMs: 90 },
      })
    }),
  120_000,
)

it.live(
  "deferred first step publishes without waiting on a held write transaction",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const firstStepID = Session.ID.make("ses_wc_first_step")
      yield* seedSession(db, { id: firstStepID, slug: "wc_first_step", messages: 0 })
      const bus = yield* Bus.Service
      const held = yield* Deferred.make<void>()
      const competitor = yield* Effect.forkScoped({ startImmediately: true })(
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Effect.sleep("25 millis")
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* Deferred.await(held)
      const assistantMessageID = SessionMessage.ID.make("msg_wc_first_step")
      const before = performance.now()
      const event = yield* bus.publishDeferred(SessionEvent.Step.Started, {
        sessionID: firstStepID,
        agent: Agent.ID.make("build"),
        model: { id: Model.ID.make("test-model"), providerID: Provider.ID.make("test") },
        assistantMessageID,
        started: 0,
      })
      const wallMs = Number((performance.now() - before).toFixed(3))
      const pending = bus.buffer.pending(firstStepID).count
      console.log(
        JSON.stringify({
          scenario: "deferred-first-step-under-write-contention",
          count: 1,
          contentionMs: 25,
          transactions: 0,
          busyOrLocked: 0,
          wallMs,
          pending,
        }),
      )
      expect(event.type).toBe(SessionEvent.Step.Started.type)
      expect(pending).toBeGreaterThan(0)
      expect(wallMs).toBeLessThan(25)
      yield* Fiber.join(competitor)
      yield* bus.buffer.barrier(firstStepID)
      const rows = yield* db.select().from(EventTable).where(eq(EventTable.id, event.id)).all()
      expect(rows).toHaveLength(1)
      const store = yield* SessionStore.Service
      expect((yield* store.context(firstStepID)).some((message) => message.id === assistantMessageID)).toBe(true)
    }),
  120_000,
)

it.live(
  "deferred inbox admission is zero transactions but only durable after a barrier",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = Session.ID.make("ses_wc_inbox_admit")
      yield* seedSession(db, { id: sessionID, slug: "wc_inbox_admit", messages: 0 })
      const bus = yield* Bus.Service
      const inbox = yield* SessionInbox.Service
      const held = yield* Deferred.make<void>()
      const competitor = yield* Effect.forkScoped({ startImmediately: true })(
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Effect.sleep("25 millis")
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* Deferred.await(held)
      const inboxID = SessionMessage.ID.make("msg_wc_inbox_admit")
      const before = performance.now()
      yield* bus.publishDeferred(SessionEvent.InboxEnqueued, {
        inboxID,
        sessionID,
        item: { type: "user", payload: { text: "deferred prompt" }, delivery: "queue" },
      })
      const wallMs = Number((performance.now() - before).toFixed(3))
      const pending = bus.buffer.pendingDurable(sessionID)
      console.log(
        JSON.stringify({
          scenario: "deferred-inbox-admission-under-write-contention",
          count: 1,
          contentionMs: 25,
          transactions: 0,
          busyOrLocked: 0,
          wallMs,
          pending,
        }),
      )
      expect(pending).toBe(true)
      expect(wallMs).toBeLessThan(25)
      yield* Fiber.join(competitor)
      yield* bus.buffer.barrier(sessionID)
      const rows = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.session_id, sessionID)).all()
      expect(rows).toHaveLength(1)
      expect(rows[0]?.id).toBe(inboxID)
      const boundary = yield* SessionInbox.boundary(db, sessionID, "input")
      expect(boundary._tag).toBe("Promote")
      expect((yield* inbox.list(sessionID)).map((item) => item.id)).toContain(inboxID)
    }),
  120_000,
)

it.live(
  "synchronous prompt admission waits on the writer lock and is durable immediately",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = Session.ID.make("ses_wc_inbox_sync")
      yield* seedSession(db, { id: sessionID, slug: "wc_inbox_sync", messages: 0 })
      const inbox = yield* SessionInbox.Service
      const held = yield* Deferred.make<void>()
      const competitor = yield* Effect.forkScoped({ startImmediately: true })(
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Effect.sleep("25 millis")
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* Deferred.await(held)
      const inboxID = SessionMessage.ID.make("msg_wc_inbox_sync")
      const before = performance.now()
      yield* inbox.admit({
        id: inboxID,
        sessionID,
        item: { type: "user", payload: { text: "synchronous prompt" }, delivery: "queue" },
      })
      const wallMs = Number((performance.now() - before).toFixed(3))
      console.log(
        JSON.stringify({
          scenario: "synchronous-inbox-admission-under-write-contention",
          count: 1,
          contentionMs: 25,
          transactions: 1,
          busyOrLocked: 0,
          wallMs,
          pending: false,
        }),
      )
      expect(wallMs).toBeGreaterThanOrEqual(10)
      const rows = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.session_id, sessionID)).all()
      expect(rows).toHaveLength(1)
      yield* Fiber.join(competitor)
    }),
  120_000,
)

it.live(
  "deferred terminal release is zero transactions and clears the claim after a barrier",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = Session.ID.make("ses_wc_terminal_release")
      yield* seedSession(db, { id: sessionID, slug: "wc_terminal_release", messages: 0 })
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      yield* store.claim(sessionID)
      expect(yield* store.listSuspended()).toContain(sessionID)
      const held = yield* Deferred.make<void>()
      const competitor = yield* Effect.forkScoped({ startImmediately: true })(
        db
          .transaction(() =>
            Effect.gen(function* () {
              yield* Deferred.succeed(held, undefined)
              yield* Effect.sleep("25 millis")
            }),
          )
          .pipe(Effect.orDie),
      )
      yield* Deferred.await(held)
      const before = performance.now()
      yield* bus.buffer.append(
        sessionID,
        SessionEvent.Execution.Succeeded,
        { sessionID },
        { commit: () => store.release(sessionID) },
      )
      const wallMs = Number((performance.now() - before).toFixed(3))
      console.log(
        JSON.stringify({
          scenario: "deferred-terminal-release-under-write-contention",
          count: 1,
          contentionMs: 25,
          transactions: 0,
          busyOrLocked: 0,
          wallMs,
          pending: bus.buffer.pendingDurable(sessionID),
        }),
      )
      expect(wallMs).toBeLessThan(25)
      yield* Fiber.join(competitor)
      yield* bus.buffer.barrier(sessionID)
      expect(yield* store.listSuspended()).not.toContain(sessionID)
    }),
  120_000,
)

it.live(
  "rebuild the session list after an update under a held write transaction",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seedSessions(db, 100)
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const search = yield* SessionSearch.Service
      yield* benchmark({
        scenario: "session-list-rebuild-after-update-under-write-contention",
        run: (index) =>
          withContention(
            db,
            Effect.gen(function* () {
              const title = `Contended list title ${suffix(index)}`
              yield* bus.publish(SessionEvent.Renamed, { sessionID: Session.ID.make("ses_wc_list_0000000"), title })
              const sessions = yield* store.list({ project: Project.ID.global, limit: 100 })
              const listed = yield* search.search({ projectID: Project.ID.global, limit: 100 })
              return { sessions, listed, title }
            }),
          ),
        verify: (value, index) => {
          const typed = value as {
            sessions: ReadonlyArray<{ title: string }>
            listed: { sessions?: ReadonlyArray<{ title: string }> }
            title: string
          }
          expect(typed.sessions).toHaveLength(100)
          expect(typed.listed.sessions?.length ?? 0).toBe(100)
          expect(typed.sessions.some((session) => session.title === typed.title)).toBe(true)
          expect(typed.listed.sessions?.some((session) => session.title === typed.title)).toBe(true)
        },
        // Measured 2026-12-02 idle: median 8.212 ms, p95 9.611 ms (file-backed WAL). p95 gate keeps
        // order-of-magnitude headroom above the loaded figure.
        limits: { medianWallMs: 75, p95WallMs: 180 },
      })
    }),
  120_000,
)
