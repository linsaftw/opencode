// Cold history read: the first load after seeding runs the full SQL, parse, decode and hydrate path (no revision gate).
import { expect } from "bun:test"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { SessionHistory } from "@opencode/core/session/history"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"
import { longSessionID, seed } from "./fixture"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)

it.effect(
  "cold history read over 10000 messages",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seed(db, { messages: 10_000, sessions: 1 })
      const cpu = process.cpuUsage()
      const start = performance.now()
      const history = yield* SessionHistory.load(db, longSessionID, "latest")
      const used = process.cpuUsage(cpu)
      console.log(JSON.stringify({ cold10k: true, wallMs: +(performance.now() - start).toFixed(1), cpuMs: +((used.user + used.system) / 1000).toFixed(1) }))
      expect(history).toHaveLength(10_000)
    }),
  120_000,
)
