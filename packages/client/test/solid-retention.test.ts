import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { createData, evictForBytes } from "../src/solid"
import { OpenCode } from "../src/promise"

// `evictForBytes` is the whole byte-budget decision, pure so it is testable without a reactive scope (client's default
// test runner resolves Solid's server build, where effects do not run; only the TUI package preloads reactivity).
function budget(input: {
  retained: string[]
  recent: string[]
  bytes: Record<string, number>
  protectedRoots?: string[]
  live?: string[]
  limit: number
}) {
  return evictForBytes({
    retained: new Set(input.retained),
    recent: input.recent,
    bytesOf: (root) => input.bytes[root] ?? 0,
    protectedRoots: new Set(input.protectedRoots ?? []),
    live: (root) => (input.live ?? []).includes(root),
    budget: input.limit,
  })
}

test("a small retained session survives while a large one is evicted", () => {
  const dropped = budget({
    retained: ["big", "small", "mid"],
    recent: ["mid", "small", "big"],
    bytes: { big: 50_000, small: 1_000, mid: 2_000 },
    limit: 10_000,
  })
  expect(dropped).toEqual(["big"])
})

test("the current session is never evicted even when it alone exceeds the budget", () => {
  const dropped = budget({
    retained: ["current", "other"],
    recent: ["current", "other"],
    bytes: { current: 50_000, other: 1_000 },
    protectedRoots: ["current"],
    limit: 10_000,
  })
  expect(dropped).not.toContain("current")
})

test("keep sessions are never evicted for bytes", () => {
  const dropped = budget({
    retained: ["kept", "other"],
    recent: ["other", "kept"],
    bytes: { kept: 40_000, other: 1_000 },
    protectedRoots: ["kept"],
    limit: 10_000,
  })
  expect(dropped).not.toContain("kept")
})

test("a live root (running turn or pending input) is never evicted", () => {
  const dropped = budget({
    retained: ["running", "pending", "current"],
    recent: ["current", "pending", "running"],
    bytes: { running: 40_000, pending: 40_000, current: 1_000 },
    protectedRoots: ["current"],
    live: ["running", "pending"],
    limit: 10_000,
  })
  expect(dropped).toEqual([])
})

test("nothing is evicted while total bytes are under budget", () => {
  const dropped = budget({
    retained: ["a", "b", "current"],
    recent: ["current", "b", "a"],
    bytes: { a: 3_000, b: 3_000, current: 1_000 },
    protectedRoots: ["current"],
    limit: 10_000,
  })
  expect(dropped).toEqual([])
})

test("evicts in least-recently-used order at the byte boundary", () => {
  // Recency [current, c, b, a]. 13k total needs only the oldest (a, 4k) gone to reach 9k; b and c are more recent.
  const dropped = budget({
    retained: ["a", "b", "c", "current"],
    recent: ["current", "c", "b", "a"],
    bytes: { a: 4_000, b: 4_000, c: 4_000, current: 1_000 },
    protectedRoots: ["current"],
    limit: 10_000,
  })
  expect(dropped).toEqual(["a"])
})

test("drops more than one by LRU when a single drop cannot reach the budget", () => {
  // 20k total, budget 10k: walking oldest-first drops a(3k), b(3k), c(3k), d(1k) to reach 10k. Recency keeps the four
  // most-recent (current, d, c, b) as long as possible, so the oldest go first and d goes last.
  const dropped = budget({
    retained: ["a", "b", "c", "d", "current"],
    recent: ["current", "d", "c", "b", "a"],
    bytes: { a: 3_000, b: 3_000, c: 3_000, d: 1_000, current: 10_000 },
    protectedRoots: ["current"],
    limit: 10_000,
  })
  expect(dropped).toEqual(["a", "b", "c", "d"])
})

test("an unchanged under-budget pass drops nothing, so the effect cannot thrash", () => {
  const args = {
    retained: ["a", "b"],
    recent: ["b", "a"],
    bytes: { a: 3_000, b: 3_000 },
    limit: 10_000,
  }
  expect(budget(args)).toEqual([])
  expect(budget(args)).toEqual([])
  expect(budget(args)).toEqual([])
})

function page(messages: Array<{ id: string; text: string }>, next?: string) {
  return Response.json({
    data: messages.map((m) => ({ ...m, type: "user", time: { created: 1 } })),
    cursor: next ? { next } : {},
  })
}

test("data.session.message.bytes tracks sync, older pages and eviction in O(page)", async () => {
  const first = [{ id: "msg_2", text: "b".repeat(1000) }]
  const older = [{ id: "msg_1", text: "a".repeat(3000) }]
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const url = new URL((input instanceof Request ? input : new Request(input, init)).url)
      if (url.pathname.endsWith("/message")) return url.searchParams.get("cursor") ? page(older) : page(first, "msg_2")
      return Response.json({ data: [] })
    },
  })
  const setup = createRoot((dispose) => ({
    data: createData({ api: () => api, directory: "/project", event: { on: () => () => {}, listen: () => () => {} } }),
    dispose,
  }))
  try {
    expect(setup.data.session.message.bytes("ses_x")).toBe(0)
    await setup.data.session.message.sync("ses_x")
    const afterFirst = setup.data.session.message.bytes("ses_x")
    expect(afterFirst).toBeGreaterThan(1000)
    await setup.data.session.message.loadMore("ses_x")
    const afterOlder = setup.data.session.message.bytes("ses_x")
    expect(afterOlder).toBeGreaterThan(afterFirst + 3000)
    setup.data.session.evict("ses_x")
    expect(setup.data.session.message.bytes("ses_x")).toBe(0)
  } finally {
    setup.dispose()
  }
})
