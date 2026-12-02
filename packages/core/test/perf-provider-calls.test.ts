import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"

const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of(location({ directory: AbsolutePath.make("perf-provider-calls") })),
)
const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Provider.node, Credential.node, Integration.node, Bus.node]), [
    Location.node.replace(locationLayer),
  ]),
)

// Regression guard for the per-call cost of Provider reads: each read queries the integration
// availability view exactly once, and never resolves a full integration list or credential secret.
describe("Provider reads per call", () => {
  it.effect("each snapshot-backed read lists integration availability once", () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const providers = yield* Provider.Service

      let availabilityReads = 0
      let listReads = 0
      const availability = integrations.availability
      const list = integrations.list
      Object.assign(integrations, {
        availability: () => {
          availabilityReads++
          return availability()
        },
        list: () => {
          listReads++
          return list()
        },
      })

      const count = (read: Effect.Effect<unknown>) =>
        Effect.gen(function* () {
          availabilityReads = 0
          listReads = 0
          yield* read
          return { availabilityReads, listReads }
        })

      expect(yield* count(providers.available())).toEqual({ availabilityReads: 1, listReads: 0 })
      expect(yield* count(providers.snapshot())).toEqual({ availabilityReads: 1, listReads: 0 })
      expect(yield* count(providers.all())).toEqual({ availabilityReads: 0, listReads: 0 })
    }),
  )
})
