import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

const sessionID = "ses_transport_retry"
// A declared error carrying the message a closed socket produces, without
// throwing out of the fixture's request handler.
function transportFailure() {
  return json({ message: "Transport: fetch failed" }, { status: 400 })
}
const location = { directory, project: { id: "project", directory, canonical: directory } }
const models = [
  { id: "model", providerID: "demo", name: "Demo Model", variants: [] },
  { id: "other", providerID: "demo", name: "Other Model", variants: [] },
]

async function launch(input: { sessionModel?: string; failures?: number; recent?: boolean } = {}) {
  const state = await tmpdir()
  if (input.recent)
    await Bun.write(
      path.join(state.path, "model.json"),
      JSON.stringify({
        recent: [
          { providerID: "demo", modelID: "model" },
          { providerID: "demo", modelID: "other" },
        ],
      }),
    )
  const calls = { model: 0, agent: 0, prompt: 0 }
  const setup = await createAppFixture({
    state: state.path,
    args: { sessionID },
    fetch: async (url, request) => {
      if (url.pathname === `/api/session/${sessionID}` && request.method === "GET")
        return json({
          data: {
            id: sessionID,
            projectID: "project",
            title: "Transport retry fixture",
            agent: "build",
            model: { providerID: "demo", id: input.sessionModel ?? "model" },
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model") return json({ location, data: models })
      if (url.pathname === `/api/session/${sessionID}/model` && request.method === "POST") {
        calls.model += 1
        if (calls.model <= (input.failures ?? 0)) return transportFailure()
        return new Response(null, { status: 204 })
      }
      if (url.pathname === `/api/session/${sessionID}/agent` && request.method === "POST") {
        calls.agent += 1
        return transportFailure()
      }
      if (url.pathname === `/api/session/${sessionID}/prompt`) {
        calls.prompt += 1
        return json({ data: {} })
      }
      return undefined
    },
  })
  await setup.ready
  return {
    setup,
    calls,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

test("an unchanged selection sends the prompt without switching model or agent", async () => {
  const app = await launch({ failures: Number.MAX_SAFE_INTEGER })
  await using _ = app
  await app.setup.waitForFrame((frame) => frame.includes("Demo Model"), { maxPasses: 120 })
  await app.setup.mockInput.typeText("hello")
  await app.setup.waitForFrame((frame) => frame.includes("hello"))
  app.setup.mockInput.pressEnter()
  await app.setup.waitForFrame(() => app.calls.prompt === 1, { maxPasses: 120 })
  expect(app.calls.model).toBe(0)
  expect(app.calls.agent).toBe(0)
  expect(app.setup.captureCharFrame()).not.toContain("Failed to switch model")
}, 10_000)

test("a changed model retried after a transport failure sends the prompt", async () => {
  const app = await launch({ failures: 1, recent: true })
  await using _ = app
  await app.setup.waitForFrame((frame) => frame.includes("Demo Model"), { maxPasses: 120 })
  app.setup.mockInput.pressKey("F2")
  await app.setup.waitForFrame((frame) => frame.includes("Other Model"), { maxPasses: 120 })
  await app.setup.mockInput.typeText("hello")
  await app.setup.waitForFrame((frame) => frame.includes("hello"))
  app.setup.mockInput.pressEnter()
  await app.setup.waitForFrame(() => app.calls.prompt === 1, { maxPasses: 120 })
  expect(app.calls.model).toBe(2)
  expect(app.setup.captureCharFrame()).not.toContain("Failed to switch model")
}, 10_000)

test("a changed model that keeps failing on transport stops after one retry", async () => {
  const app = await launch({ failures: Number.MAX_SAFE_INTEGER, recent: true })
  await using _ = app
  await app.setup.waitForFrame((frame) => frame.includes("Demo Model"), { maxPasses: 120 })
  app.setup.mockInput.pressKey("F2")
  await app.setup.waitForFrame((frame) => frame.includes("Other Model"), { maxPasses: 120 })
  await app.setup.mockInput.typeText("hello")
  await app.setup.waitForFrame((frame) => frame.includes("hello"))
  app.setup.mockInput.pressEnter()
  await app.setup.waitForFrame(() => app.calls.model === 2, { maxPasses: 120 })
  await app.setup.waitForFrame((frame) => frame.includes("Failed to switch model"), { maxPasses: 120 })
  await app.setup.waitForFrame(() => app.calls.model === 2, { maxPasses: 10 })
  expect(app.calls.model).toBe(2)
  expect(app.calls.prompt).toBe(0)
}, 10_000)
