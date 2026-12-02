import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Bus } from "@opencode/core/bus"
import { Credential } from "@opencode/core/credential"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Integration } from "@opencode/core/integration"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { State } from "@opencode/core/state"
import { AbsolutePath } from "@opencode/core/schema"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Model } from "@opencode/schema/model"
import { testEffect } from "../../lib/effect"
import { budget } from "./benchmark"

// Self-contained probe for the two hot paths of a Location start and its first prompt:
// a batch of provider/model catalog registrations, and the reads/settings a model resolution makes.
// Prints one JSON line per scenario with median/p95 wall and CPU milliseconds. No wall-clock gate.

const directory = AbsolutePath.make("/benchmark/provider-catalog")
const locationLayer = Layer.succeed(
  Location.Service,
  Location.Service.of({
    directory,
    workspaceID: undefined,
    project: { id: Project.ID.global, directory, canonical: directory },
    vcs: undefined,
  }),
)

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Provider.node, Credential.node, Integration.node, Bus.node]), [
    Location.node.replace(locationLayer),
  ]),
)

const providerCount = 24
const modelCount = 6
const ids = Array.from({ length: providerCount }, (_, index) => Provider.ID.make(`bench-provider-${index}`))
const definitions = (round: number) =>
  ids.map((id) => ({
    info: {
      ...Provider.Info.empty(id),
      name: `Benchmark provider ${id} ${round}`,
      package: "@opencode/ai/providers/openai",
    },
    models: Array.from({ length: modelCount }, (_, index) =>
      Model.Info.default(id, Model.ID.make(`bench-model-${index}`)),
    ),
  }))

const settings: Provider.Settings = {
  apiKey: "benchmark-key",
  timeout: 30_000,
  headerTimeout: 300_000,
  chunkTimeout: 900_000,
  encoding: "gzip",
  tls: { cert: "certificate", key: "key" },
  reasoningEffort: "high",
}

const percentile = (samples: readonly number[], fraction: number) => {
  const sorted = [...samples].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return Number(sorted[index].toFixed(3))
}

const measure = <A, E, R>(
  scenario: string,
  options: {
    readonly iterations?: number
    readonly run: (index: number) => Effect.Effect<A, E, R>
    readonly verify?: (value: A, index: number) => void
  },
) =>
  Effect.gen(function* () {
    const warmup = 2
    const iterations = options.iterations ?? 9
    for (let index = -warmup; index < 0; index++) yield* options.run(index).pipe(Effect.asVoid)
    const wall: number[] = []
    const cpu: number[] = []
    for (let index = 0; index < iterations; index++) {
      const before = process.cpuUsage()
      const started = performance.now()
      const value = yield* options.run(index)
      wall.push(performance.now() - started)
      const used = process.cpuUsage(before)
      cpu.push((used.user + used.system) / 1000)
      if (options.verify) options.verify(value, index)
    }
    const result = {
      scenario,
      count: iterations,
      warmup,
      medianWallMs: percentile(wall, 0.5),
      p95WallMs: percentile(wall, 0.95),
      medianCpuMs: percentile(cpu, 0.5),
      p95CpuMs: percentile(cpu, 0.95),
    }
    console.log(JSON.stringify(result))
    return result
  })

it.live(
  "provider catalog rebuild and model-resolution reads (JSON probe)",
  () =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service

      const rebuild = yield* measure("catalog-rebuild", {
        iterations: 7,
        run: (round) =>
          Effect.gen(function* () {
            // Plugins memoize their definitions, so the same arrays are replayed across rebuilds.
            const defs = definitions(round)
            yield* State.batch(
              Effect.forEach(defs, (definition) => providers.transform((editor) => editor.add(definition)), {
                discard: true,
              }),
            )
            return yield* providers.snapshot()
          }).pipe(Effect.scoped),
        verify: (snapshot) => expect(snapshot.records.size).toBe(providerCount),
      })
      // Measured 2026-12-02: median 8.342 ms (p95 13.09). Budget ~3x median.
      budget(rebuild, { medianWallMs: 25, p95WallMs: 40 })

      // Keep these registrations alive for the read scenarios; the test body owns their scope.
      const seeded = definitions(0)
      yield* State.batch(
        Effect.forEach(seeded, (definition) => providers.transform((editor) => editor.add(definition)), {
          discard: true,
        }),
      )

      const reads = yield* measure("model-resolution-reads", {
        iterations: 25,
        run: () =>
          Effect.gen(function* () {
            const info = yield* providers.get(ids[0]!)
            const snapshot = yield* providers.snapshot()
            const all = yield* providers.all()
            return { info, snapshot, all }
          }),
        verify: ({ info, snapshot, all }) => {
          expect(info?.id).toBe(ids[0])
          expect(snapshot.records.size).toBe(providerCount)
          expect(all.length).toBe(providerCount)
        },
      })
      // Measured 2026-12-02: median 0.132 ms (p95 0.215). Budget ~3x median.
      budget(reads, { medianWallMs: 0.4, p95WallMs: 0.7 })

      const settingsResult = yield* measure("model-resolution-settings", {
        iterations: 25,
        // Amplify the pure helper cost so it clears Effect-runtime and timer noise.
        run: () =>
          Effect.sync(() => {
            type Result = {
              native: ReturnType<typeof Provider.nativeSettings>
              inherited: ReturnType<typeof Provider.modelSettings>
              timeouts: ReturnType<typeof Provider.timeouts>
              encoding: ReturnType<typeof Provider.encoding>
              tls: ReturnType<typeof Provider.tls>
            }
            let result!: Result
            for (let index = 0; index < 50; index++) {
              result = {
                native: Provider.nativeSettings(settings),
                inherited: Provider.modelSettings(settings),
                timeouts: Provider.timeouts(settings, "gemini-pro"),
                encoding: Provider.encoding(settings),
                tls: Provider.tls(settings),
              }
            }
            return result
          }),
        verify: (result) => {
          expect(result.native).toHaveProperty("apiKey", "benchmark-key")
          expect(result.inherited).toHaveProperty("reasoningEffort", "high")
          expect(result.timeouts.headerTimeout).toBe(300_000)
          expect(result.encoding).toBe("gzip")
          expect(result.tls).toEqual({ cert: "certificate", key: "key" })
        },
      })
      // Measured 2026-12-02: median 0.179 ms (p95 0.314), 50x amplified helper loop. Budget ~3x median.
      budget(settingsResult, { medianWallMs: 0.6, p95WallMs: 1.1 })

      expect(rebuild.count).toBe(7)
      expect(reads.count).toBe(25)
      expect(settingsResult.count).toBe(25)
    }),
  30_000,
)
