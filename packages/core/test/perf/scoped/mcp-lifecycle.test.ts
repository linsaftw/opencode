import { describe, expect } from "bun:test"
import { ConfigMCP } from "@opencode/schema/config/mcp"
import { Cause, Context, Deferred, Effect, Exit, Layer } from "effect"
import { ChildProcessSpawner, type ChildProcess } from "effect/process"
import { Environment } from "@opencode/core/environment/index"
import { testEffect } from "../../lib/effect"
import { fakeStdio } from "../../mcp/fixture/fake-stdio"
import { integration, until, world } from "../../mcp/harness"

const it = testEffect(Layer.empty)

const local = (command: string) => new ConfigMCP.Local({ type: "local", command: [command] })

const commandName = (command: ChildProcess.Command): string =>
  command._tag === "StandardCommand" ? command.command : commandName(command.left)

/** Times one readiness read; a 1s bound fails the probe if a read starts waiting on a server. */
const measure = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const started = performance.now()
    const exit = yield* effect.pipe(Effect.timeout("1 second"), Effect.exit)
    return {
      ok: Exit.isSuccess(exit),
      value: Exit.isSuccess(exit) ? exit.value : undefined,
      cause: Exit.isFailure(exit) ? Cause.pretty(exit.cause) : undefined,
      ms: performance.now() - started,
    }
  })

describe("MCP lifecycle readiness", () => {
  it.live("flush and tool reads return before a slow or crashing server settles", () =>
    Effect.gen(function* () {
      const slow = fakeStdio()
      const failing = fakeStdio()
      failing.state.broken = "crashed before initialize"
      const gate = yield* Deferred.make<void>()
      slow.state.gate = gate

      const slowEnv = Context.get(yield* Layer.build(slow.environment), Environment.Service)
      const failingEnv = Context.get(yield* Layer.build(failing.environment), Environment.Service)
      const environment = Layer.succeed(
        Environment.Service,
        Environment.local(
          ChildProcessSpawner.make((command) =>
            commandName(command) === "slow" ? slowEnv.spawner.spawn(command) : failingEnv.spawner.spawn(command),
          ),
        ),
      )

      const opened = performance.now()
      const place = yield* (yield* world).open({
        servers: { slow: local("slow"), broken: local("broken") },
        environment,
      })
      const openMs = performance.now() - opened
      // Release the held spawn before the Location closes: its scope waits for the handshake.
      yield* Effect.addFinalizer(() => Deferred.succeed(gate, undefined).pipe(Effect.ignore))

      const flush = yield* measure(place.mcpTool.flush)
      const gateStillHeld = yield* Deferred.isDone(gate).pipe(Effect.map((done) => !done))
      const mcpTools = yield* measure(place.mcp.tools())
      const registry = yield* measure(place.tools.list())
      const instructions = yield* measure(place.mcp.instructions())
      const status = yield* place.mcp.servers()

      console.log(
        JSON.stringify({
          scenario: "mcp-lifecycle-readiness",
          openMs: Number(openMs.toFixed(3)),
          flushMs: Number(flush.ms.toFixed(3)),
          mcpToolsMs: Number(mcpTools.ms.toFixed(3)),
          registryMs: Number(registry.ms.toFixed(3)),
          instructionsMs: Number(instructions.ms.toFixed(3)),
          cause: [flush, mcpTools, registry, instructions].flatMap((read) => (read.ok ? [] : [read.cause])),
          slowHandshakeStillHeld: gateStillHeld,
          slowStatus: status.find((item) => item.name === "slow")?.status,
          brokenStatus: status.find((item) => item.name === "broken")?.status,
        }),
      )

      // Reads completed without either handshake: the slow spawn is still held and neither tool is listed.
      expect(flush.ok).toBe(true)
      expect(mcpTools.ok).toBe(true)
      expect(registry.ok).toBe(true)
      expect(instructions.ok).toBe(true)
      expect(gateStillHeld).toBe(true)
      expect(mcpTools.value).toEqual([])
      expect(registry.value?.map((tool) => tool.id)).not.toContain("slow_echo")

      // Releasing the slow spawn lists its tools; the crashing server keeps none.
      yield* Deferred.succeed(gate, undefined)
      expect(yield* until("slow to settle", place.status("slow"), (value) => value?.status === "connected")).toEqual({
        status: "connected",
      })
      expect(
        yield* until(
          "slow tools in the registry",
          place.tools.list().pipe(Effect.map((tools) => tools.map((tool) => tool.id))),
          (ids) => ids.includes("slow_echo"),
        ),
      ).toContain("slow_echo")
      expect((yield* until("broken to settle", place.status("broken"), (value) => value?.status === "failed"))?.status).toBe(
        "failed",
      )
      expect(yield* place.mcp.tools().pipe(Effect.map((tools) => tools.some((tool) => tool.server === "broken")))).toBe(
        false,
      )
    }),
  )

  it.live("slow integration registration does not hold up a Location", () =>
    Effect.gen(function* () {
      const remote = (name: string) =>
        new ConfigMCP.Remote({ type: "remote", url: `http://127.0.0.1:1/${name}`, oauth: {} })
      const registrations: string[] = []
      const slowIntegration = integration(() =>
        Effect.sleep("300 millis").pipe(
          Effect.as({ dispose: Effect.void }),
          Effect.tap(() => Effect.sync(() => registrations.push("done"))),
        ),
      )
      const opened = performance.now()
      const place = yield* (yield* world).open({
        servers: { one: remote("one"), two: remote("two") },
        integration: slowIntegration,
      })
      const openMs = performance.now() - opened
      const flush = yield* measure(place.mcpTool.flush)
      console.log(
        JSON.stringify({
          scenario: "mcp-integration-registration",
          openMs: Number(openMs.toFixed(3)),
          flushMs: Number(flush.ms.toFixed(3)),
          registrations: registrations.length,
        }),
      )
      expect(flush.ok).toBe(true)
    }),
  )
})
