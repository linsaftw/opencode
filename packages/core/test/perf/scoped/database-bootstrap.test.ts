// File-backed bootstrap benchmarks: cold open (fresh file, full schema bootstrap) and
// warm open (already-migrated file, `applyOnly` only) measured separately with real budgets.
//
// This is the probe that established the boot bootstrap cost. `Database.layer` for a file
// path opens the database, applies tuning pragmas, runs migrations and builds the read-only
// connection; that work happens on every cold start. The gap between the two scenarios is the
// one-time schema bootstrap cost (`schema.up` DDL, index creation, the migration journal);
// the warm scenario is what an established install pays on every later boot.
//
// Measured 2026-12-02 on this machine from the production `Database` service: cold open
// median ~15 ms (fresh file, 69 migrations), warm open median ~1-2 ms. Limits below are ~3x
// those medians and exist to catch an order-of-magnitude regression such as replaying
// migrations on an already-migrated file or repeating schema reads, not scheduler drift.
import { expect, test } from "bun:test"
import path from "path"
import { Context, Effect, Layer } from "effect"
import { Database } from "@opencode/core/database/database"
import { Global } from "@opencode/util/global"
import { benchmark, budget } from "./benchmark"
import { tmpdir } from "../../fixture/tmpdir"

/** A `Global` service rooted at the temp directory so `Database.layer` can resolve relative paths. */
const globalLayer = (root: string) =>
  Layer.succeed(Global.Service, Global.make({ data: root, cache: root, config: root, state: root, tmp: root }))

/** Build the production service over a file path, then close it so the file lock is released. */
const openOnce = (file: string, root: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(Database.layer({ path: file }).pipe(Layer.provide(globalLayer(root))))
      return Context.get(context, Database.Service)
    }),
  )

test(
  "file-backed bootstrap stays within its cold/warm budgets",
  async () => {
    await using tmp = await tmpdir()

    const results = await Effect.gen(function* () {
      const collected = []

      // Every iteration bootstraps a brand-new file, so the measured span is the full
      // cold bootstrap every time (no warm caches shared between files).
      const cold = yield* benchmark("bootstrap-cold-open", {
        warmup: 1,
        iterations: 7,
        run: (index) => openOnce(path.join(tmp.path, `cold-${index}.db`), tmp.path),
        verify: (service) => expect(service.db).toBeDefined(),
      })
      budget(cold, { medianWallMs: 45, p95WallMs: 90 })

      // One file, migrated by the first open; later opens take the `applyOnly` path.
      const warmFile = path.join(tmp.path, "warm.db")
      yield* openOnce(warmFile, tmp.path)
      const warm = yield* benchmark("bootstrap-warm-open", {
        warmup: 1,
        iterations: 7,
        run: () => openOnce(warmFile, tmp.path),
        verify: (service) => expect(service.read).toBeDefined(),
      })
      budget(warm, { medianWallMs: 8, p95WallMs: 16 })

      collected.push(cold, warm)
      return collected
    }).pipe(Effect.runPromise)

    expect(results).toHaveLength(2)
    // The warm path must skip the one-time bootstrap; if they matched, cold work is repeating.
    expect(results[1].medianWallMs).toBeLessThan(results[0].medianWallMs)
  },
  120_000,
)
