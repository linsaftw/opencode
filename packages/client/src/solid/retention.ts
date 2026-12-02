import { createEffect, untrack, type Accessor } from "solid-js"
import type { Data } from "./data"

/**
 * Picks the roots to drop so retained history fits `budget`, in least-recently-used order. Pure so it is testable
 * without a reactive scope. `recent` is most-recent-first; a protected, live or already-dropped root is skipped and the
 * walk stops only when nothing evictable remains, so a kept/current/live root over budget degrades gracefully instead of
 * being dropped.
 */
export function evictForBytes(input: {
  retained: ReadonlySet<string>
  recent: readonly string[]
  bytesOf: (root: string) => number
  protectedRoots: ReadonlySet<string>
  live: (root: string) => boolean
  budget: number
}) {
  const dropped: string[] = []
  let total = [...input.retained].reduce((sum, root) => sum + input.bytesOf(root), 0)
  for (let index = input.recent.length - 1; index >= 0 && total > input.budget; index--) {
    const root = input.recent[index]
    if (input.protectedRoots.has(root) || !input.retained.has(root) || input.live(root)) continue
    total -= input.bytesOf(root)
    dropped.push(root)
  }
  return dropped
}

export function createSessionRetention(input: {
  session: Pick<Data["session"], "list" | "root" | "evict"> & {
    message?: Pick<Data["session"]["message"], "list" | "bytes">
    family?: (sessionID: string) => readonly string[]
    status?: (sessionID: string) => string
    pending?: Pick<Data["session"]["pending"], "list">
  }
  current: Accessor<string | undefined>
  keep: Accessor<readonly string[]>
  limit: number
  /** Approximate retained history budget across retained roots, in the units `message.bytes` reports. */
  bytes?: number
}) {
  let previous: string | undefined
  let recent: string[] = []
  let evicted = new Map<string, string>()

  // A root's family, so a root's retained size and liveness count every descendant `evict(root)` would drop.
  const members = (root: string) => untrack(() => input.session.family?.(root) ?? [root])
  const sizeOf = (root: string) =>
    untrack(() => members(root).reduce((total, id) => total + (input.session.message?.bytes?.(id) ?? 0), 0))
  // A live root has a running turn or pending input; it is never dropped to meet the byte budget.
  const live = (root: string) =>
    untrack(() =>
      members(root).some(
        (id) =>
          (input.session.status?.(id) ?? "idle") === "running" ||
          (input.session.pending?.list(id)?.length ?? 0) > 0,
      ),
    )

  createEffect(() => {
    const viewed = input.current()
    const current = viewed === undefined ? undefined : input.session.root(viewed)
    const keep = new Set(input.keep().map((id) => input.session.root(id)))
    // Resolve again when metadata arrives, but only navigation advances recency.
    recent = [
      ...new Set([
        ...(viewed !== previous && current !== undefined ? [current] : []),
        ...recent.map((id) => input.session.root(id)),
      ]),
    ]
    previous = viewed
    const retained = new Set([...keep, ...recent.filter((id) => !keep.has(id)).slice(0, input.limit)])
    if (current !== undefined) retained.add(current)

    // Bytes are an additional bound on top of the count limit. Kept and on-screen roots are protected, and dropping a
    // root only ever removes transcript history: the store keeps pending/outbox rows, and a live root is skipped here.
    if (input.bytes !== undefined) {
      const protectedRoots = new Set([...keep, ...(current !== undefined ? [current] : [])])
      for (const root of evictForBytes({ retained, recent, bytesOf: sizeOf, protectedRoots, live, budget: input.bytes }))
        retained.delete(root)
    }

    recent = recent.filter((id) => retained.has(id))

    const count = (id: string) => untrack(() => input.session.message?.list(id).length ?? 0)
    const excluded = new Map(
      input.session.list().flatMap((session) => {
        const root = input.session.root(session.id)
        return retained.has(root) ? [] : [[session.id, root] as const]
      }),
    )
    // New descendants and non-retained sessions repopulated by background turns need eviction even when their root was already evicted.
    const roots = new Set(
      [...excluded].filter(([id, root]) => evicted.get(id) !== `${root}:${count(id)}`).map(([, root]) => root),
    )
    untrack(() => roots.forEach((root) => input.session.evict(root)))
    evicted = new Map([...excluded].map(([id, root]) => [id, `${root}:${count(id)}`]))
  })
}
