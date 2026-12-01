import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

const sessionID = "ses_transport_retry"
// A declared error carrying the message a closed socket produces, without
// throwing out of the fixture's request handler.
function transportFailure() {
  return json({ message: "Transport: fetch failed" }, { status: 400 })
}
const location = { directory, project: { id: "project", directory, canonical: directory } }
const session = {
  id: sessionID,
  projectID: "project",
  title: "Transport retry fixture",
  agent: "build",
  model: { providerID: "demo", id: "model" },
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}

async function launch(failures: number) {
  let modelCalls = 0
  const setup = await createAppFixture({
    args: { sessionID },
    fetch: async (url, request) => {
      if (url.pathname === `/api/session/${sessionID}` && request.method === "GET") return json({ data: session })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/inbox` || url.pathname === `/api/session/${sessionID}/permission`)
        return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === `/api/session/${sessionID}/model` && request.method === "POST") {
        modelCalls += 1
        if (modelCalls <= failures) return transportFailure()
        return new Response(null, { status: 204 })
      }
      return undefined
    },
  })
  await setup.ready
  return { setup, calls: () => modelCalls }
}

test("a model switch retried after a transport failure succeeds", async () => {
  const { setup, calls } = await launch(1)
  await using _ = setup
  await setup.waitForFrame((frame) => frame.includes("Demo Model"), { maxPasses: 120 })
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => calls() === 2, { maxPasses: 120 })
  expect(setup.captureCharFrame()).not.toContain("Failed to switch model")
}, 10_000)

test("a model switch that keeps failing on transport stops after one retry", async () => {
  const { setup, calls } = await launch(Number.MAX_SAFE_INTEGER)
  await using _ = setup
  await setup.waitForFrame((frame) => frame.includes("Demo Model"), { maxPasses: 120 })
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => calls() === 2, { maxPasses: 120 })
  await setup.waitForFrame(() => calls() === 2, { maxPasses: 10 })
  expect(calls()).toBe(2)
}, 10_000)
