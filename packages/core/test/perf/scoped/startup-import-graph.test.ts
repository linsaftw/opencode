// Startup import-graph cost probe.
//
// Cold measurement technique: every sample spawns a fresh `bun -e` child that starts its timer
// immediately before `await import(<absolute source path>)`. A fresh process is the only reliable
// way to clear Bun's module cache from inside a test, and it costs one process start (~6-10ms:
// `Bun.spawnSync({ cmd: [process.execPath, "-e", ""] })` measured 6.7ms for 3 spawns) plus bun's
// own bootstrap; the timer starts after bootstrap, so that fixed cost is excluded from the sample.
// Only 3 samples per cold scenario are used to keep this file usable inside `test/perf/scoped`.
//
// Baselines recorded 2026-12-02 on this machine (Linux, dev 3f99d8c7df), medians of 5 cold probes:
//   @opencode/server/fetch (server entry graph)  1263 1284 1291 1326 1402 -> 1291ms
//   @opencode/core/models-dev/bundled (10.3MB text asset)  31 33 34 37 43 -> 34ms
//   warm second import of @opencode/core/models-dev -> under 1ms (module cache hit)
// Budgets are roughly 3x those medians. They gate order-of-magnitude import regressions
// (a heavy eagerly imported module, a much larger bundled asset), not drift.
import { describe, expect, it } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { benchmark, budget } from "./benchmark"

const root = path.resolve(import.meta.dir, "../../../../..")
const serverFetch = path.join(root, "packages/server/src/fetch.ts")
const bundledSnapshot = path.join(root, "packages/core/src/models-dev/bundled.ts")

function coldImportMs(file: string) {
  const script = `const started=performance.now();await import(${JSON.stringify(file)});console.log(JSON.stringify({ms:performance.now()-started}))`
  const child = Bun.spawnSync({
    cmd: [process.execPath, "-e", script],
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  if (child.exitCode !== 0) throw new Error(`cold import of ${file} failed: ${child.stderr.toString()}`)
  const line = child.stdout
    .toString()
    .trim()
    .split("\n")
    .findLast((entry) => entry.startsWith("{"))
  if (!line) throw new Error(`cold import of ${file} printed no measurement`)
  return JSON.parse(line).ms as number
}

describe("startup import graph", () => {
  it("imports the server entry graph cold", async () => {
    const result = await Effect.runPromise(
      benchmark("cold-import-server-fetch", {
        iterations: 3,
        warmup: 0,
        run: () => Effect.sync(() => coldImportMs(serverFetch)),
        verify: (ms) => expect(ms).toBeGreaterThan(0),
      }),
    )
    budget(result, { medianWallMs: 3900, p95WallMs: 5200 })
  })

  it("imports the bundled models-dev snapshot cold", async () => {
    const result = await Effect.runPromise(
      benchmark("cold-import-models-dev-bundled", {
        iterations: 3,
        warmup: 0,
        run: () => Effect.sync(() => coldImportMs(bundledSnapshot)),
        verify: (ms) => expect(ms).toBeGreaterThan(0),
      }),
    )
    budget(result, { medianWallMs: 120, p95WallMs: 200 })
  })

  // Eager repeated import of a hot package entry is a module-cache lookup: cold parse and eval
  // dominate startup, so this stays at essentially zero. The warmup run pays the first import.
  it("imports the hot models-dev entry warm", async () => {
    const result = await Effect.runPromise(
      benchmark("warm-import-models-dev", {
        iterations: 5,
        warmup: 1,
        run: () => Effect.tryPromise(() => import("@opencode/core/models-dev")),
        verify: (module) => expect(module.ModelsDev).toBeDefined(),
      }),
    )
    budget(result, { medianWallMs: 5 })
  })
})
