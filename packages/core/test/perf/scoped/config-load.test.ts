import path from "path"
import fs from "fs/promises"
import { expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigIntegration } from "@opencode/core/config/integration"
import { Credential } from "@opencode/core/credential"
import { WellKnown } from "@opencode/core/wellknown"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { Info } from "@opencode/schema/config"
import { IntegrationID } from "@opencode/schema/integration-id"
import { emptyCredentialNode, emptyWellknownNode } from "../../fixture/config-nodes"
import { withEnv } from "../../fixture/env"
import { location } from "../../fixture/location"
import { testEffect } from "../../lib/effect"
import { benchmark } from "./benchmark"

const it = testEffect(Layer.empty)

// Representative startup config: providers/models, agents, permissions, MCP, plugins, instructions and overrides.
// Written once; warm reloads alternate an integration document instead of rewriting these files.
const configText = () =>
  JSON.stringify({
    $schema: "https://opencode.ai/config.json",
    shell: "bash",
    model: "bench-provider-0/bench-model-0",
    username: "{env:OPENCODE_PERF_USER}",
    permissions: [
      { action: "bash", resource: "*", effect: "ask" },
      { action: "edit", resource: "src/**", effect: "allow" },
      { action: "read", resource: "*", effect: "allow" },
      { action: "webfetch", resource: "*", effect: "deny" },
    ],
    agents: Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [
        `bench-agent-${index}`,
        {
          description: `Benchmark agent ${index}`,
          mode: index === 0 ? "primary" : "subagent",
          model: "bench-provider-0/bench-model-0",
          steps: 10 + index,
        },
      ]),
    ),
    mcp: {
      timeout: { startup: 5_000, catalog: 5_000, execution: 60_000 },
      servers: {
        local: { type: "local", command: ["node", "server.js"] },
        remote: { type: "remote", url: "https://example.com/mcp" },
      },
    },
    plugins: ["@opencode/plugin-demo", { package: "@opencode/plugin-extra", options: { level: 2 } }],
    instructions: ["AGENTS.md", "docs/guide.md"],
    providers: Object.fromEntries(
      Array.from({ length: 6 }, (_, provider) => [
        `bench-provider-${provider}`,
        {
          name: `Benchmark provider ${provider}`,
          package: "@opencode/ai/providers/openai",
          models: Object.fromEntries(
            Array.from({ length: 4 }, (_, model) => [
              `bench-model-${model}`,
              {
                name: `Benchmark model ${model}`,
                cost: { input: model, output: model * 2 },
                limit: { context: 128_000, output: 8_192 },
              },
            ]),
          ),
        },
      ]),
    ),
  })

// No watches: the benchmark drives reloads directly, so readiness rescans do not add extra passes.
const quietWatcher = Layer.succeed(
  Watcher.Service,
  Watcher.Service.of({ subscribe: () => Effect.succeed(Stream.empty) }),
)

const configLayer = (directory: string, globalDirectory: string) => {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(
      location({ directory: AbsolutePath.make(directory) }, { projectDirectory: AbsolutePath.make(directory) }),
    ),
  )
  return AppNodeBuilder.build(LayerNode.group([Config.node, Bus.node]), [
    Config.node.replace(Config.configured({ system: false })),
    Location.node.replace(locationLayer),
    Global.node.replace(Global.layerWith({ config: globalDirectory, home: path.join(globalDirectory, "home") })),
    Credential.node.replace(emptyCredentialNode),
    WellKnown.node.replace(emptyWellknownNode),
    Watcher.node.replace(quietWatcher),
  ])
}

const writeFixture = (project: string, global: string) =>
  Effect.promise(async () => {
    await fs.mkdir(project, { recursive: true })
    await fs.mkdir(global, { recursive: true })
    await fs.writeFile(path.join(global, "opencode.json"), configText())
    await fs.writeFile(
      path.join(project, "opencode.json"),
      JSON.stringify({
        default_agent: "bench-agent-0",
        permissions: [{ action: "bash", resource: "git *", effect: "allow" }],
      }),
    )
  })

it.live(
  "config load cold/warm",
  () =>
    withEnv({ OPENCODE_PERF_USER: "bench-user" }, () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireRelease(
          // Keep the fixture out of the huge system temp directory: discovery walks every ancestor and listing
          // thousands of unrelated entries would dominate the measured config load.
          Effect.promise(() => fs.mkdtemp(path.join(process.cwd(), ".perf-config-"))),
          (dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true })),
        )
        const project = path.join(tmp, "project")
        const global = path.join(tmp, "global")

        yield* writeFixture(project, global)

        const cold = yield* benchmark("config-load-cold", {
          iterations: 15,
          warmup: 2,
          run: () =>
            Effect.gen(function* () {
              const config = yield* Config.Service
              return yield* config.entries()
            }).pipe(Effect.provide(configLayer(project, global)), Effect.scoped),
          verify: (entries) => {
            const fixture = entries.find(
              (entry) => entry.type === "document" && entry.path?.startsWith(global) && entry.info.providers,
            )
            expect(fixture?.type === "document" && Object.keys(fixture.info.providers ?? {}).length).toBe(6)
          },
        })

        // Warm reload: alternate an integration document so each iteration runs a full load without the
        // watcher's 100 ms debounce. The timed effect returns only after the reload finished.
        const integration = (round: number) =>
          new ConfigIntegration.Document({
            type: "document",
            integrationID: IntegrationID.make("bench"),
            connection: { type: "env", name: "BENCH_INTEGRATION" },
            info: new Info({ providers: { [`bench-integration-${round % 2}`]: { name: `integration ${round % 2}` } } }),
          })
        const context = yield* Layer.build(configLayer(project, global))
        const warm = yield* benchmark("config-load-warm", {
          iterations: 15,
          warmup: 2,
          run: (round) =>
            Effect.gen(function* () {
              const config = yield* Config.Service
              yield* config.integration!(IntegrationID.make("bench"), integration(round))
              return yield* config.entries()
            }).pipe(Effect.provide(context)),
          verify: (entries) => {
            expect(entries.some((entry) => entry.type === "document" && entry.info.providers)).toBe(true)
          },
        })

        expect(cold.medianWallMs).toBeGreaterThan(0)
        expect(warm.medianWallMs).toBeGreaterThan(0)
      }),
    ),
  60_000,
)
