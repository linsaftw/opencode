import { expect, test } from "bun:test"
import path from "node:path"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

type RestoreSession = {
  id: string
  title: string
  directory?: string
  parentID?: string
  archived?: number
}

function sessionInfo(input: RestoreSession) {
  return {
    id: input.id,
    parentID: input.parentID,
    projectID: "proj_test",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0, archived: input.archived },
    title: input.title,
    location: { directory: input.directory ?? directory },
  }
}

function sessionStateFile(root: string) {
  return path.join(root, "session.json")
}

async function launch(input: { last?: string; args?: { sessionID?: string }; sessions?: RestoreSession[] }) {
  const state = await tmpdir()
  if (input.last !== undefined)
    await Bun.write(sessionStateFile(state.path), JSON.stringify({ pinned: [], last: input.last }))
  const sessions = new Map((input.sessions ?? []).map((item) => [item.id, item]))
  const requested: string[] = []
  const setup = await createAppFixture({
    state: state.path,
    args: input.args,
    fetch: async (url, request) => {
      if (request.method === "GET" && /^\/api\/session\/[^/]+\/(inbox|message)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const match = url.pathname.match(/^\/api\/session\/([^/]+)$/)
      if (!match || request.method !== "GET") return undefined
      const id = match[1]!
      requested.push(id)
      const session = sessions.get(id)
      if (!session)
        return json({ _tag: "SessionNotFoundError", sessionID: id, message: `Session not found: ${id}` }, { status: 404 })
      return json({ data: sessionInfo(session) })
    },
  })
  return {
    setup,
    requested,
    state,
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await state[Symbol.asyncDispose]()
    },
  }
}

async function waitForLast(root: string, predicate: (last: string | undefined) => boolean) {
  const started = Date.now()
  while (Date.now() - started < 2_000) {
    const value = await Bun.file(sessionStateFile(root))
      .json()
      .catch(() => ({}))
    const last = (value as { last?: unknown }).last
    if (predicate(typeof last === "string" ? last : undefined)) return
    await Bun.sleep(10)
  }
  throw new Error("Timed out waiting for the persisted last session")
}

test("a plain launch reopens the last viewed session", async () => {
  await using run = await launch({
    last: "ses_restored",
    sessions: [{ id: "ses_restored", title: "Restored session" }],
  })

  await run.setup.ready
  await run.setup.waitForFrame((frame) => frame.includes("Restored session"))
  expect(run.requested).toContain("ses_restored")
})

test("a missing last session stays home and clears the stale id", async () => {
  await using run = await launch({ last: "ses_missing" })

  await run.setup.ready
  await run.setup.waitForFrame((frame) => frame.includes("Ask anything"))
  await waitForLast(run.state.path, (last) => last === undefined)
  expect(run.requested).toContain("ses_missing")
})

test("a session on another location is not restored", async () => {
  await using run = await launch({
    last: "ses_elsewhere",
    sessions: [{ id: "ses_elsewhere", title: "Elsewhere", directory: "/tmp/opencode/other" }],
  })

  await run.setup.ready
  await run.setup.waitForFrame((frame) => frame.includes("Ask anything"))
  await waitForLast(run.state.path, (last) => last === undefined)
})

test("an explicit --session wins over the persisted session", async () => {
  await using run = await launch({
    last: "ses_restored",
    args: { sessionID: "ses_explicit" },
    sessions: [
      { id: "ses_restored", title: "Restored session" },
      { id: "ses_explicit", title: "Explicit session" },
    ],
  })

  await run.setup.ready
  await run.setup.waitForFrame((frame) => frame.includes("Explicit session"))
  expect(run.requested).not.toContain("ses_restored")
})
