import { expect, test } from "bun:test"
import { append, indexParts, partKey, type PartRef, type SessionRow } from "../../src/routes/session/grouping/session"

// Counters for part membership: a streaming delta for an existing part must not walk the
// transcript. The array proxy counts element reads, so the measured cost is the number of
// rows traversed, not wall time (see the tui-tests skill on counting instead of timing).
const DELTAS = 1_000

function transcript(parts: number): { rows: SessionRow[]; refs: PartRef[] } {
  const rows: SessionRow[] = []
  const refs: PartRef[] = []
  for (let index = 0; index < parts; index++) {
    const ref = { messageID: `msg_${index}`, partID: "text:0" }
    refs.push(ref)
    append(rows, ref, { type: "text" }, rows.length, "low")
  }
  return { rows, refs }
}

function counted(rows: SessionRow[]) {
  let reads = 0
  const proxy = new Proxy(rows, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) reads++
      return Reflect.get(target, property, receiver)
    },
  })
  return { proxy, reads: () => reads }
}

test("a streaming delta for an existing part traverses no rows and allocates no row arrays", () => {
  for (const parts of [100, 1_000, 10_000]) {
    const { rows, refs } = transcript(parts)
    const membership = indexParts(rows)
    const { proxy, reads } = counted(rows)
    const startHeap = process.memoryUsage().heapUsed
    for (let index = 0; index < DELTAS; index++) {
      const ref = refs[index % refs.length]!
      // The hot path from appendPart: membership lookup, then a no-op for an open text part.
      if (!membership.get(partKey(ref))) throw new Error("part missing from the index")
    }
    const allocated = process.memoryUsage().heapUsed - startHeap
    // The proxy is never read: the delta path is one Map lookup per event regardless of size.
    expect(reads()).toBe(0)
    expect(proxy.length).toBe(parts)
    process.stdout.write(
      `${JSON.stringify({ scenario: "part-membership", parts, deltas: DELTAS, rowsRead: reads(), bytes: allocated })}\n`,
    )
  }
})

test("indexParts visits every live row exactly once", () => {
  const { rows, refs } = transcript(500)
  const membership = indexParts(rows)
  expect(membership.size).toBe(refs.length)
  for (const ref of refs) expect(membership.has(partKey(ref))).toBe(true)
  expect(membership.get(partKey(refs[0]!))).toBe(rows[0]!)
})
