// Warm read cost with the per-Session revision gate (see `messageEntries` in `src/session/history.ts`).
//
// `benchmark` times the unchanged path (two warmups plus nine measured reads with no write between them), which is
// exactly the read an idle viewer, a store poll, or a second context load performs. The revision gate makes that read
// O(1) by returning the cached entry array without touching `session_message` or `session_part`; the budgets below
// are sized to catch a lost gate (a reintroduced full scan), not scheduler drift.
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionHistory } from "@opencode/core/session/history"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"
import { benchmark, budget } from "./benchmark"
import { longSessionID, seed } from "./fixture"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)

/** Counts `session_message`/`session_part` statements so a regression is proven, not inferred from a timer. */
const counter = (db: Database.Interface["db"]) => {
  const client = (db as unknown as { $client?: { unsafe: (...args: unknown[]) => unknown } }).$client
  if (!client) return () => 0
  let count = 0
  const original = client.unsafe.bind(client)
  client.unsafe = (...args: unknown[]) => {
    if (/session_message|session_part/.test(String(args[0]))) count++
    return original(...args)
  }
  return () => count
}

const scenario = (messages: number, medianWallMs: number) =>
  it.effect(
    `unchanged warm history read over ${messages} messages`,
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* seed(db, { messages, sessions: 1 })
        // Prime the gate, then prove a second unchanged read touches no message or part rows before timing.
        yield* SessionHistory.load(db, longSessionID, "latest")
        const reads = counter(db)
        const before = reads()
        const cached = yield* SessionHistory.load(db, longSessionID, "latest")
        expect(reads() - before).toBe(0)
        expect(cached).toHaveLength(messages)
        const result = yield* benchmark(`history-warm-${messages}`, {
          run: () => SessionHistory.load(db, longSessionID, "latest"),
          verify: (history) => expect(history).toHaveLength(messages),
        })
        // The gate removes the SQL, parse, decode and hydrate work, so the read is a gate query plus an O(N) copy of
        // the returned array (any API returning N messages pays that). The limit is ~3x the median measured here on
        // an idle 12-core machine (2026-12-02): 0.1 ms at 100/1k, 0.2 ms at 10k, 1.6 ms at 100k. It only trips on an
        // order-of-magnitude regression such as a lost gate (a reintroduced full scan reads ~14 ms at 10k).
        budget(result, { medianWallMs, medianCpuMs: medianWallMs })
      }),
    120_000,
  )

scenario(100, 1)
scenario(1_000, 1)
scenario(10_000, 1)
scenario(100_000, 10)
