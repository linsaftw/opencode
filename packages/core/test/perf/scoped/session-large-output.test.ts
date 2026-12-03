// Large tool-output cost: one assistant message whose completed tool part carries a 1 KB, 1 MB or 50 MB text output.
// Each scenario seeds a fresh in-memory database, times the projector's write of the tool part, then times the first
// `SessionHistory.load` (the cold full SQL, parse, decode and hydrate path), and reports the stored part bytes.
import { expect } from "bun:test"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { Agent } from "@opencode/core/agent"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionHistory } from "@opencode/core/session/history"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionPartTable, SessionTable } from "@opencode/core/session/sql"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { Money } from "@opencode/schema/money"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "../../lib/effect"

const layer = AppNodeBuilder.build(
  LayerNode.group([Database.node, Bus.node, SessionProjector.node, SessionInbox.node, SessionStore.node]),
  [Bus.node.replace(Bus.configured({ persist: true }))],
)
const it = testEffect(layer)
const directory = AbsolutePath.make("/project")
const model = { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }

const scenario = (size: number) =>
  it.effect(
    `large tool output ${size} bytes`,
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const bus = yield* Bus.Service
        const sessionID = Session.ID.make(`ses_large_output_${size}`)
        const assistantMessageID = SessionMessage.ID.make(`msg_large_output_${size}`)
        yield* db
          .insert(ProjectTable)
          .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(SessionTable)
          .values({
            id: sessionID,
            project_id: Project.ID.global,
            slug: `large-output-${size}`,
            directory,
            title: `Large tool output ${size}`,
            version: "test",
          })
          .onConflictDoNothing()
          .run()
          .pipe(Effect.orDie)
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.defaultID,
          model,
          started: 1,
        })
        const text = "x".repeat(size)
        const cpu = process.cpuUsage()
        const start = performance.now()
        yield* bus.publish(SessionEvent.Tool.Input.Started, {
          sessionID,
          assistantMessageID,
          id: "call_large",
          name: "read",
        })
        yield* bus.publish(SessionEvent.Tool.Called, {
          sessionID,
          assistantMessageID,
          id: "call_large",
          input: { path: "large.txt" },
          executed: true,
        })
        yield* bus.publish(SessionEvent.Tool.Success, {
          sessionID,
          assistantMessageID,
          id: "call_large",
          executed: true,
          content: [{ type: "text", text }],
        })
        const used = process.cpuUsage(cpu)
        const writeMs = performance.now() - start
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.make(0),
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        })

        const cpuCold = process.cpuUsage()
        const startCold = performance.now()
        const history = yield* SessionHistory.load(db, sessionID, "latest")
        const usedCold = process.cpuUsage(cpuCold)
        const coldMs = performance.now() - startCold

        const stored = yield* db
          .select({ bytes: sql<number>`coalesce(sum(length(${SessionPartTable.data})), 0)` })
          .from(SessionPartTable)
          .where(sql`${SessionPartTable.message_id} = ${assistantMessageID}`)
          .get()
          .pipe(Effect.orDie)

        console.log(
          JSON.stringify({
            bytes: size,
            writeMs: +writeMs.toFixed(1),
            writeCpuMs: +((used.user + used.system) / 1000).toFixed(1),
            coldMs: +coldMs.toFixed(1),
            coldCpuMs: +((usedCold.user + usedCold.system) / 1000).toFixed(1),
            partBytes: stored?.bytes ?? 0,
          }),
        )
        const message = history[0]
        expect(message.type).toBe("assistant")
        expect(message.type === "assistant" ? message.content[0] : undefined).toMatchObject({
          type: "tool",
          state: { status: "completed", content: [{ type: "text", text }] },
        })
        expect(stored?.bytes ?? 0).toBeGreaterThan(size)
      }),
    180_000,
  )

scenario(1_024)
scenario(1_048_576)
scenario(52_428_800)
