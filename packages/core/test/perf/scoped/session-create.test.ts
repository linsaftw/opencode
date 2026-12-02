// Scoped probe for `Session.create` against a real Location inside a git worktree subdirectory.
//
// The measured path is the full public create: directory canonicalization, project
// resolution and persistence, durable `session.created` commit (sequence + event row +
// projected session row) and the first read of the created session. Setup (git init,
// first resolve, subdirectory creation) happens outside the timed loop.
import { expect } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Project } from "@opencode/core/project"
import { AbsolutePath, RelativePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"
import { initGit } from "../../fixture/git"
import { offlineModels } from "../../fixture/models"
import { tmpdirScoped } from "../../fixture/tmpdir"
import { benchmark, budget } from "./benchmark"
import { seedSessionList } from "./fixture"
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    Project.node,
    LocationServiceMap.node,
    SessionProjector.node,
    SessionStore.node,
    Session.node,
  ]),
  [
    Bus.node.replace(Bus.configured({ persist: true })),
    SessionExecution.node.replace(SessionExecution.noopLayer),
    offlineModels,
  ],
)
const it = testEffect(layer)
it.live(
  "session-create-in-subdirectory",
  () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const root = AbsolutePath.make(path.join(tmp.path, "repo"))
      const subdirectory = AbsolutePath.make(path.join(root, "packages", "app"))
      yield* Effect.promise(async () => {
        await initGit(root)
        const { mkdir } = await import("fs/promises")
        await mkdir(subdirectory, { recursive: true })
      })
      const location = Location.Ref.make({ directory: subdirectory })
      const sessions = yield* Session.Service
      const projects = yield* Project.Service
      // Warm the project/git caches and persist the project/worktree rows outside the loop.
      const warm = yield* sessions.create({ location, title: "warmup" })
      expect(warm.location.directory).toBe(subdirectory)
      expect(warm.subpath).toBe(RelativePath.make("packages/app"))
      const created = yield* benchmark("session-create-in-subdirectory", {
        iterations: 25,
        warmup: 5,
        run: () => sessions.create({ location, title: "benchmark create" }),
        verify: (created) => {
          expect(created.location.directory).toBe(subdirectory)
          expect(created.subpath).toBe(RelativePath.make("packages/app"))
          expect(created.projectID).toBe(warm.projectID)
        },
      })
      // Measured 2026-12-02: median 3.345 ms (p95 5.701). Budget ~3x median.
      budget(created, { medianWallMs: 10, p95WallMs: 15 })
      const known = yield* projects.list()
      expect(known.some((project) => project.id === warm.projectID)).toBe(true)
    }),
  60_000,
)

it.live(
  "session-list-100-sessions",
  () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      yield* seedSessionList(db, { sessions: 100, messagesPerSession: 50 })
      const store = yield* SessionStore.Service
      const listed = yield* benchmark("session-list-100-sessions", {
        iterations: 25,
        warmup: 5,
        run: () => store.list({ project: Project.ID.global, limit: 100 }),
        verify: (sessionList) => expect(sessionList).toHaveLength(100),
      })
      // Measured 2026-12-02: median 2.251 ms (p95 3.533) for 100 sessions x 50 messages. Budget ~3x median.
      budget(listed, { medianWallMs: 7, p95WallMs: 11 })
    }),
  60_000,
)
