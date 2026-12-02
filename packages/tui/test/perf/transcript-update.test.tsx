import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "../fixture/app"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"
// Deterministic transcript-update benchmark for a long conversation.
//
// The renderer is paused once the first transcript frame is idle, so a sample is one
// batch of events plus the explicit frames needed to paint them, without production
// frame pacing. Each sample reports whole-batch times (a batch is TRANSCRIPT_BATCH
// deltas, or TRANSCRIPT_BATCH appended turns of 4 events). Timings are reported, never
// asserted: performance.now() thresholds flake on loaded runners (see the tui-tests
// skill), so this file guards correctness and prints numbers for before/after work.
const TURNS = Number(process.env.TRANSCRIPT_TURNS ?? 100)
const WARMUP = Number(process.env.TRANSCRIPT_WARMUP ?? 1)
const SAMPLES = Number(process.env.TRANSCRIPT_SAMPLES ?? 3)
const BATCH = Number(process.env.TRANSCRIPT_BATCH ?? 3)
const id = (turn: number, role: number) => `msg_${String(turn).padStart(6, "0")}_${role}`
let durableSeq = 0
const durable = () => ({ aggregateID: "ses_perf_transcript", seq: ++durableSeq, version: 1 as const })
function messages(): SessionMessageInfo[] {
  return Array.from({ length: TURNS }, (_, turn) => [
    { type: "user" as const, id: id(turn, 0), text: `Prompt ${turn}`, time: { created: turn * 10 } },
    {
      type: "assistant" as const,
      id: id(turn, 1),
      agent: "build",
      model: { providerID: "fixture", id: "fixture" },
      // The newest message stays in flight so a text delta targets a streaming part.
      finish: turn === TURNS - 1 ? undefined : ("stop" as const),
      time: { created: turn * 10 + 1, ...(turn === TURNS - 1 ? {} : { completed: turn * 10 + 2 }) },
      content: [{ type: "text" as const, text: `Answer ${turn}` }],
    },
  ]).flat()
}
type Sample = { total: number; dispatch: number; frame: number; cpu: number }
const round = (value: number) => Math.round(value * 1000) / 1000
function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!
  return { median: round(at(0.5)), p95: round(at(0.95)), min: round(sorted[0]!) }
}
async function bench(fn: () => Promise<Sample>) {
  for (let index = 0; index < WARMUP; index++) await fn()
  const samples: Sample[] = []
  for (let index = 0; index < SAMPLES; index++) samples.push(await fn())
  return {
    total: stats(samples.map((sample) => sample.total)),
    dispatch: stats(samples.map((sample) => sample.dispatch)),
    frame: stats(samples.map((sample) => sample.frame)),
    cpu: stats(samples.map((sample) => sample.cpu)),
  }
}
function report(name: string, samples: Awaited<ReturnType<typeof bench>>) {
  const output = { scenario: name, turns: TURNS, batch: BATCH, samples: SAMPLES, ...samples }
  process.stdout.write(`${JSON.stringify(output)}\n`)
  return output
}
test("transcript update cost on a long conversation", async () => {
  await using state = await tmpdir()
  const session = {
    id: "ses_perf_transcript",
    title: "Perf transcript",
    projectID: "project",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const transcript = messages()
  await using app = await createAppFixture({
    width: 120,
    height: 40,
    state: state.path,
    args: { sessionID: session.id },
    config: { animations: false, session: { verbosity: "low" }, tabs: { enabled: false } },
    fetch: (url) => {
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({ data: transcript.toReversed(), cursor: {} })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
    },
  })
  const mounted = performance.now()
  await app.ready
  await app.waitForFrame((frame) => frame.includes(`Answer ${TURNS - 1}`))
  await app.waitForVisualIdle({ quietFrames: 3 })
  const initial = performance.now() - mounted
  app.renderer.pause()
  // Apply a batch of events, then paint until `marker` is on screen. Paused renders do
  // not advance on their own, so the reactive flush is driven by explicit frames. The
  // marker must be the text the batch adds, never text already painted: an SSE chunk is
  // delivered asynchronously, so a pre-existing marker would let the loop stop before the
  // store applies the batch.
  const run = async (emit: (index: number) => void, marker: string, count = BATCH): Promise<Sample> => {
    if (app.captureCharFrame().includes(marker)) throw new Error(`marker already present: ${marker}`)
    const cpu = process.cpuUsage()
    const start = performance.now()
    for (let index = 0; index < count; index++) emit(index)
    const dispatched = performance.now()
    for (let spin = 0; spin < 200; spin++) {
      await Bun.sleep(0)
      await app.renderOnce()
      if (app.captureCharFrame().includes(marker)) break
    }
    const end = performance.now()
    if (!app.captureCharFrame().includes(marker)) throw new Error(`missing marker ${marker}`)
    const used = process.cpuUsage(cpu)
    // Whole-batch times: a batch is 3 deltas or 3 turns, so a per-event divisor differs by scenario.
    return {
      total: end - start,
      dispatch: dispatched - start,
      frame: end - dispatched,
      cpu: (used.user + used.system) / 1000,
    }
  }
  let token = 0
  const deltas = report(
    "text-delta",
    await bench(() => {
      const base = token
      token += BATCH
      return run(
        (index) =>
          app.events.emit({
            id: `evt_perf_delta_${base + index}`,
            created: 1_000_000 + base + index,
            type: "session.text.delta",
            data: {
              sessionID: session.id,
              assistantMessageID: id(TURNS - 1, 1),
              ordinal: 0,
              delta: ` tok${base + index}`,
            },
          }),
        `tok${base + BATCH - 1}`,
      )
    }),
  )
  expect(app.captureCharFrame()).toContain(`tok${token - 1}`)
  let reply = 0
  const appends = report(
    "append-message",
    await bench(() => {
      const turns = Array.from({ length: BATCH }, () => reply++)
      return run(
        (index) => {
          const turn = turns[index]!
          const assistant = id(TURNS + turn, 1)
          const created = 2_000_000 + turn * 100
          app.events.emit({
            id: `evt_perf_start_${turn}`,
            created,
            type: "session.step.started",
            durable: durable(),
            data: {
              sessionID: session.id,
              assistantMessageID: assistant,
              agent: "build",
              model: { providerID: "fixture", id: "fixture" },
              started: created,
            },
          })
          app.events.emit({
            id: `evt_perf_text_started_${turn}`,
            created: created + 1,
            type: "session.text.started",
            durable: durable(),
            data: { sessionID: session.id, assistantMessageID: assistant, ordinal: 0 },
          })
          app.events.emit({
            id: `evt_perf_reply_${turn}`,
            created: created + 2,
            type: "session.text.delta",
            data: { sessionID: session.id, assistantMessageID: assistant, ordinal: 0, delta: `Reply ${turn}` },
          })
          app.events.emit({
            id: `evt_perf_end_${turn}`,
            created: created + 3,
            type: "session.step.ended",
            durable: durable(),
            data: {
              sessionID: session.id,
              assistantMessageID: assistant,
              finish: "stop",
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
          })
        },
        `Reply ${turns[BATCH - 1]}`,
      )
    }),
  )
  expect(app.captureCharFrame()).toContain(`Reply ${reply - 1}`)
  process.stdout.write(
    `${JSON.stringify({ initialRenderMs: round(initial), scenarios: [deltas.scenario, appends.scenario] })}\n`,
  )
}, 30_000)
