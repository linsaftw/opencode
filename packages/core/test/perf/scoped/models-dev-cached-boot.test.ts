import { describe, expect, it } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "fs/promises"
import path from "path"
import { Bus } from "@opencode/core/bus"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { bodyDigest, ModelsDev } from "@opencode/core/models-dev"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import snapshotText from "../../../src/models-dev/snapshot.txt" with { type: "text" }
import { benchmark } from "./benchmark"

// A server that already fetched the catalog before boots with both a KV-cached body and the normalized memo on
// disk. That is the steady state of every later boot, so it is the one worth measuring: the question is how much
// of the cached-catalog path is spent re-parsing a body whose normalized form is already on disk.
const cacheKey = "models-dev:v4:catalog"
const metaKey = `${cacheKey}:meta`

const values = new Map<string, KV.Value>([
  [
    cacheKey,
    { updatedAt: Date.now(), digest: bodyDigest(snapshotText), body: snapshotText },
  ],
  [metaKey, { updatedAt: Date.now(), digest: bodyDigest(snapshotText) }],
])

const kv = Layer.mock(KV.Service, {
  get: (key) => Effect.sync(() => values.get(key)),
  set: (key, value) =>
    Effect.sync(() => {
      values.set(key, value)
    }),
  remove: (key) =>
    Effect.sync(() => {
      values.delete(key)
    }),
})

const get = (speeds: boolean, cache: string) =>
  ModelsDev.Service.use((service) => service.get(speeds)).pipe(
    Effect.provide(
      Layer.fresh(
        AppNodeBuilder.build(LayerNode.group([ModelsDev.node, Bus.node]), [
          ModelsDev.node.replace(ModelsDev.configured({ fetch: false })),
          KV.node.replace(kv),
          Global.node.replace(Global.layerWith({ cache })),
        ]),
      ),
    ),
    Effect.scoped,
    Effect.runPromise,
  )

describe("perf models-dev cached boot", () => {
  it("ModelsDev.get with a KV body and a warm normalized memo", async () => {
    const cache = await fs.mkdtemp(path.join(process.cwd(), ".perf-models-dev-"))
    try {
      const first = await get(false, cache)
      const models = first.reduce((sum, item) => sum + item.models.length, 0)
      const result = await Effect.runPromise(
        benchmark("models-dev-cached-boot", {
          iterations: 9,
          warmup: 1,
          run: () => Effect.promise(() => get(false, cache)),
          verify: (snapshots) => expect(snapshots.length).toBe(first.length),
        }),
      )
      console.log(JSON.stringify({ ...result, bytes: snapshotText.length, providers: first.length, models }))
      expect(first.length).toBeGreaterThan(0)
    } finally {
      await fs.rm(cache, { recursive: true, force: true })
    }
  }, 600_000)
})
