// Scoped probe for the long-session history read path (`SessionHistory.load` -> `messageEntries`).
//
// Each scenario seeds a real in-memory session with N user messages, reads it once to warm the
// decoded-history cache, then measures repeated reads of the unchanged history. That repeated read
// is what a long conversation pays on every step, so the benchmark isolates per-row cache
// validation and array rebuilding from the one-time decode.
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionHistory } from "@opencode/core/session/history"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"
import { benchmark } from "./benchmark"
import { longSessionID, seed } from "./fixture"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)

const scenario = (name: string, messages: number) =>
  it.effect(
    `warm history read over ${messages} messages`,
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        yield* seed(db, { messages, sessions: 1 })
        yield* SessionHistory.load(db, longSessionID, "latest")
        yield* benchmark(`history-read-warm-${name}`, {
          run: () => SessionHistory.load(db, longSessionID, "latest"),
          verify: (history) => expect(history).toHaveLength(messages),
        })
      }),
    120_000,
  )

scenario("100", 100)
scenario("1000", 1_000)
scenario("10000", 10_000)
