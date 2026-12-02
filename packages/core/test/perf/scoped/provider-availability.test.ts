import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "../../fixture/location"
import { testEffect } from "../../lib/effect"
import { benchmark, budget } from "./benchmark"

// Paired probe for the warm-cache path of `Provider.snapshot`: the narrow availability
// projection it now reads, against the full `Integration.list` projection it used to read
// on every call. Same seed, same process, so the difference is the decode work removed.

const count = 50
const directory = AbsolutePath.make("perf-integration-availability")

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Provider.node, Credential.node, Integration.node, Bus.node]), [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory })))),
  ]),
)

const integrationID = (index: number) => Integration.ID.make(`perf-avail-${index}`)
const providerID = (index: number) => Provider.ID.make(`perf-avail-provider-${index}`)

it.live(
  "warm snapshot availability projection against the full integration list (JSON probe)",
  () =>
    Effect.gen(function* () {
      const integrations = yield* Integration.Service
      const providers = yield* Provider.Service
      const credentials = yield* Credential.Service

      yield* integrations.transform((editor) => {
        for (let index = 0; index < count; index++) {
          const id = integrationID(index)
          editor.update(id, (integration) => {
            integration.name = `Perf ${index}`
          })
          editor.method.update({
            integrationID: id,
            method: { id: Integration.MethodID.make("oauth"), type: "oauth", label: "OAuth" },
            authorize: () => Effect.die("unused authorize"),
          })
        }
      })
      yield* providers.transform((editor) => {
        for (let index = 0; index < count; index++) {
          editor.update(providerID(index), (provider) => {
            provider.integrationID = integrationID(index)
          })
        }
      })
      for (let index = 0; index < count; index++) {
        yield* credentials.create({
          integrationID: integrationID(index),
          value: Credential.OAuth.make({
            type: "oauth",
            methodID: Integration.MethodID.make("oauth"),
            access: `access-${index}`,
            refresh: `refresh-${index}`,
            expires: 0,
            metadata: { organization: `org-${index}`, project: `project-${index}` },
          }),
        })
      }

      // Warm the snapshot cache once so the measured span is the hit path.
      yield* providers.snapshot()

      const warm = yield* benchmark("provider-snapshot-warm", {
        iterations: 50,
        run: () => providers.snapshot(),
        verify: (snapshot) => expect(snapshot.available).toHaveLength(count),
      })
      // Measured 2026-12-02 (50 integrations, 3 runs): median 0.149-0.213 ms. Budget ~3x.
      budget(warm, { medianWallMs: 0.7, p95WallMs: 1.0 })

      const availability = yield* benchmark("integration-availability", {
        iterations: 50,
        run: () => integrations.availability(),
        verify: (view) => expect(view).toHaveLength(count),
      })
      // Measured 2026-12-02: median 0.101-0.128 ms. Budget ~3x.
      budget(availability, { medianWallMs: 0.45, p95WallMs: 0.7 })

      const full = yield* benchmark("integration-list-full", {
        iterations: 50,
        run: () => integrations.list(),
        verify: (view) => expect(view).toHaveLength(count),
      })
      // Measured 2026-12-02: median 0.662-0.876 ms, the path a warm snapshot used to pay. Budget ~3x.
      budget(full, { medianWallMs: 2.6, p95WallMs: 4.0 })
    }),
  30_000,
)
