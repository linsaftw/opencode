export * as SessionWriteBuffer from "./write-buffer.js"

import { createHash } from "node:crypto"
import { Clock, Effect, Exit, Option, Queue, Scope, Semaphore } from "effect"
import { Event } from "@opencode/schema/event"
import type { Location } from "@opencode/schema/location"

/**
 * Memory-first session write buffer.
 *
 * Stream fragments are appended here instead of being committed one by one. A single
 * process-wide writer fiber drains every Session's queue and hands one batch to the
 * bus, which commits it under one transaction. `append` never awaits the writer; only
 * an explicit `barrier` waits for the batch to reach the bus.
 *
 * Crash semantics: only buffered events may be lost with the process. Durable step,
 * inbox, and execution lifecycle events keep going through `Bus.publish` directly.
 */

/** Soft per-Session limits. Reaching them forces an immediate flush. */
const SESSION_EVENTS = 512
const SESSION_BYTES = 1024 * 1024
/** Soft global limits. Reaching them forces an immediate flush. */
const GLOBAL_EVENTS = 4096
const GLOBAL_BYTES = 8 * 1024 * 1024
/** Hard global ceiling. Past this a new append is dropped and counted as degraded. */
const HARD_GLOBAL_EVENTS = GLOBAL_EVENTS * 2
const HARD_GLOBAL_BYTES = GLOBAL_BYTES * 2

/** Hard per-Session ceiling. Past this a new append must publish synchronously or drop. */
const SESSION_HARD_EVENTS = SESSION_EVENTS * 4
const SESSION_HARD_BYTES = SESSION_BYTES * 4

export interface AppendOptions {
  /** Stable identity (for example a fragment ordinal) so a retried flush can dedupe. */
  readonly key?: string
  readonly id?: Event.ID
  readonly created?: number
  readonly location?: Location.Ref
  readonly metadata?: Record<string, unknown>
  /** Local operational projection committed atomically with a durable event. */
  readonly commit?: (seq: number) => Effect.Effect<void, unknown>
  /**
   * Synchronous fallback used when the buffer cannot accept the event (hard caps,
   * or a Session whose barrier timed out). The caller must publish with the given id
   * so a late flush dedupes instead of projecting twice.
   */
  readonly fallback?: (id: Event.ID) => Effect.Effect<Event.Payload>
}

/** One buffered event handed to the bus for a batched commit. */
export interface BatchItem {
  readonly definition: Event.Definition
  readonly id: Event.ID
  readonly created: number
  readonly location?: Location.Ref
  readonly metadata?: Record<string, unknown>
  readonly data: unknown
  readonly commit?: (seq: number) => Effect.Effect<void, unknown>
}

export interface Pending {
  readonly count: number
  readonly bytes: number
}

export interface Degraded {
  /** Appends dropped at the hard ceiling because the writer could not keep up. */
  readonly dropped: number
  /** Appends that crossed a soft limit and forced a flush. */
  readonly forced: number
  /** Appends that fell back to a synchronous publish under pressure. */
  readonly fallback: number
}

export interface Interface {
  readonly append: <D extends Event.Definition>(
    sessionID: string,
    definition: D,
    data: Event.Data<D>,
    options?: AppendOptions,
  ) => Effect.Effect<Event.Payload<D>>
  /** Waits until every event appended for this Session before the call has been committed. */
  readonly barrier: (sessionID: string) => Effect.Effect<void>
  /** Buffered payloads for a Session, oldest first, without flushing them. */
  readonly snapshot: (sessionID: string) => ReadonlyArray<Event.Payload>
  readonly pending: (sessionID?: string) => Pending
  /** Whether any durable event for the Session is still uncommitted. */
  readonly pendingDurable: (sessionID: string) => boolean
  readonly degraded: () => Degraded
  readonly discard: (sessionID: string) => Effect.Effect<void>
  /** Drains every pending event now. Used by tests and the layer finalizer. */
  readonly flush: Effect.Effect<void>
}

/** A buffered event with the size measured once at append time. */
type BufferedItem = { readonly item: BatchItem; readonly size: number }

type SessionState = {
  items: BufferedItem[]
  bytes: number
  appended: number
  flushed: number
  /** Uncommitted durable items still in `items`. */
  durable: number
  /** A barrier timed out or the Session hit a hard cap: new appends publish synchronously. */
  forceSync: boolean
}

type FlushSlot = { readonly id: string; readonly state: SessionState; readonly take: number }

const measure = (item: BatchItem) =>
  (JSON.stringify(item.data)?.length ?? 0) + item.definition.type.length + 64

const toPayload = (item: BatchItem): Event.Payload =>
  ({
    id: item.id,
    created: item.created,
    type: item.definition.type,
    ...(item.metadata ? { metadata: item.metadata } : {}),
    ...(item.location ? { location: item.location } : {}),
    data: item.data,
  }) as Event.Payload

const deterministicID = (key: string): Event.ID =>
  Event.ID.make(`evt_${createHash("sha256").update(key).digest("hex").slice(0, 26)}`)

/**
 * Creates the buffer and starts its writer fiber in the current scope. `commit` is the
 * bus's internal batched commit; it must be idempotent for repeated deterministic ids.
 */
export const make = (options: {
  readonly commit: (items: readonly BatchItem[]) => Effect.Effect<ReadonlyArray<Event.Payload>, unknown>
}): Effect.Effect<Interface, never, Scope.Scope> =>
  Effect.gen(function* () {
    const sessions = new Map<string, SessionState>()
    const queue = yield* Queue.unbounded<void>()
    // Serializes the writer fiber and an explicit barrier's inline flush.
    const permit = Semaphore.makeUnsafe(1)
    let globalCount = 0
    let globalBytes = 0
    let dropped = 0
    let forced = 0
    let fallbacked = 0
    let nextID = 0
    // A single pending wake token coalesces every append since the last flush.
    let wakePending = false

    const state = (sessionID: string) => {
      const existing = sessions.get(sessionID)
      if (existing) return existing
      const created: SessionState = { items: [], bytes: 0, appended: 0, flushed: 0, durable: 0, forceSync: false }
      sessions.set(sessionID, created)
      return created
    }

    const flushOnce = Effect.gen(function* () {
      const slots: FlushSlot[] = []
      const batch: BatchItem[] = []
      for (const [id, session] of sessions) {
        if (session.items.length === 0) continue
        const take = session.items.length
        slots.push({ id, state: session, take })
        batch.push(...session.items.map((entry) => entry.item))
      }
      if (batch.length === 0) return
      yield* options.commit(batch)
      for (const slot of slots) {
        const removed = slot.state.items.splice(0, slot.take)
        const freed = removed.reduce((total, entry) => total + entry.size, 0)
        slot.state.bytes -= freed
        slot.state.flushed += removed.length
        slot.state.durable -= removed.filter((entry) => entry.item.definition.durable !== undefined).length
        globalCount -= removed.length
        globalBytes -= freed
        if (slot.state.items.length === 0 && sessions.get(slot.id) === slot.state) sessions.delete(slot.id)
      }
    })

    const flushExclusive = flushOnce.pipe(permit.withPermit)

    const writer = Effect.gen(function* () {
      while (true) {
        yield* Queue.take(queue)
        wakePending = false
        yield* flushExclusive.pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logError("Session write buffer flush failed", cause)
              // Retry shortly rather than dropping buffered events.
              yield* Effect.sleep("25 millis")
              wakePending = true
              Queue.offerUnsafe(queue, undefined)
            }),
          ),
        )
      }
    })

    const drain = Effect.gen(function* () {
      let guard = 0
      while (globalCount > 0 && guard++ < 64) yield* flushExclusive
    })

    yield* Effect.forkScoped(writer)
    // Registered after the writer so it runs first and drains before the fiber is interrupted.
    yield* Effect.addFinalizer(() =>
      drain.pipe(Effect.catchCause((cause) => Effect.logError("Session write buffer final flush failed", cause))),
    )

    const append: Interface["append"] = (sessionID, definition, data, appendOptions) =>
      Effect.gen(function* () {
        const created = appendOptions?.created ?? (yield* Clock.currentTimeMillis)
        // Capture the publisher's Location now: the writer fiber runs without one.
        let location = appendOptions?.location
        if (!location) {
          const { Location } = yield* Effect.promise(() => import("../location.js"))
          const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
          if (serviceLocation)
            location = { directory: serviceLocation.directory, workspaceID: serviceLocation.workspaceID }
        }
        const key = appendOptions?.key ?? `${sessionID}:${definition.type}:${nextID++}`
        const item: BatchItem = {
          definition,
          id: appendOptions?.id ?? deterministicID(key),
          created,
          data,
          ...(location ? { location } : {}),
          ...(appendOptions?.metadata ? { metadata: appendOptions.metadata } : {}),
          ...(appendOptions?.commit ? { commit: appendOptions.commit } : {}),
        }
        const payload = toPayload(item) as Event.Payload<typeof definition>
        const session = state(sessionID)
        const underPressure =
          session.forceSync ||
          session.items.length >= SESSION_HARD_EVENTS ||
          session.bytes >= SESSION_HARD_BYTES ||
          globalCount >= HARD_GLOBAL_EVENTS ||
          globalBytes >= HARD_GLOBAL_BYTES
        if (underPressure) {
          if (!appendOptions?.fallback) {
            dropped++
            return payload
          }
          fallbacked++
          return yield* appendOptions.fallback(payload.id).pipe(
            Effect.map((published) => published as Event.Payload<typeof definition>),
          )
        }
        const measured = measure(item)
        session.items.push({ item, size: measured })
        session.bytes += measured
        session.appended++
        if (definition.durable) session.durable++
        globalCount++
        globalBytes += measured
        if (
          session.items.length >= SESSION_EVENTS ||
          session.bytes >= SESSION_BYTES ||
          globalCount >= GLOBAL_EVENTS ||
          globalBytes >= GLOBAL_BYTES
        )
          forced++
        if (!wakePending) {
          wakePending = true
          yield* Queue.offer(queue, undefined)
        }
        return payload
      })

    const barrier = (sessionID: string) =>
      Effect.gen(function* () {
        const session = sessions.get(sessionID)
        if (!session || session.flushed >= session.appended) return
        const target = session.appended
        // An explicit barrier is allowed to block, but not forever: a stuck writer marks
        // the Session degraded so later appends publish synchronously.
        const completed = yield* Effect.timeoutOption(
          Effect.gen(function* () {
            while (session.flushed < target) {
              // A failed batch stays buffered for the writer's own retry. Retry it here too,
              // so a reader's barrier neither dies on a transient commit error nor returns as
              // though the batch had committed. The timeout below is the only way out.
              if (Exit.isFailure(yield* Effect.exit(flushExclusive))) yield* Effect.sleep("25 millis")
            }
          }),
          "5 seconds",
        )
        if (Option.isNone(completed)) session.forceSync = true
      }).pipe(Effect.orDie)

    const snapshot = (sessionID: string) => {
      const items = sessions.get(sessionID)?.items ?? []
      // A retried append reuses its deterministic id; expose each id once so readers do not
      // fold the same fragment twice before the batch that dedupes it reaches the bus.
      const seen = new Set<Event.ID>()
      const unique: BatchItem[] = []
      for (const entry of items) {
        if (seen.has(entry.item.id)) continue
        seen.add(entry.item.id)
        unique.push(entry.item)
      }
      return unique.map(toPayload)
    }

    const pending = (sessionID?: string): Pending => {
      if (sessionID === undefined) return { count: globalCount, bytes: globalBytes }
      const session = sessions.get(sessionID)
      return { count: session?.items.length ?? 0, bytes: session?.bytes ?? 0 }
    }

    const pendingDurable = (sessionID: string) => (sessions.get(sessionID)?.durable ?? 0) > 0

    const discard = (sessionID: string) =>
      Effect.sync(() => {
        const session = sessions.get(sessionID)
        if (!session) return
        const freed = session.items.reduce((total, entry) => total + entry.size, 0)
        globalCount -= session.items.length
        globalBytes -= freed
        session.items = []
        session.bytes = 0
        session.flushed = session.appended
        sessions.delete(sessionID)
      })

    return {
      append,
      barrier,
      snapshot,
      pending,
      pendingDurable,
      degraded: () => ({ dropped, forced, fallback: fallbacked }),
      discard,
      flush: drain.pipe(Effect.orDie),
    }
  })
