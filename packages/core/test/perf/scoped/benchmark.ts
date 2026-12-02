import { Effect } from "effect"

export interface BenchmarkOptions<A, E, R> {
  /** Measured iterations after warmup. */
  readonly iterations?: number
  /** Unmeasured iterations that prime layers, statement caches and JIT. */
  readonly warmup?: number
  /** The operation under test. `index` is unique across warmup and measured runs. */
  readonly run: (index: number) => Effect.Effect<A, E, R>
  /** Correctness check, kept inside the measured span so the result is the real path. */
  readonly verify?: (value: A, index: number) => void
}

export interface BenchmarkResult {
  readonly scenario: string
  readonly count: number
  readonly warmup: number
  readonly medianWallMs: number
  readonly p95WallMs: number
  readonly medianCpuMs: number
  readonly p95CpuMs: number
}

const percentile = (samples: readonly number[], fraction: number) => {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))
  return Number(sorted[index].toFixed(3))
}

/**
 * Fails the test when a probe exceeds its budget.
 *
 * Absolute wall-clock limits are machine dependent, so a caller sets each limit well above the
 * median it measured on an idle machine (typically 3x) and states that measurement in a comment.
 * The gate exists to catch order-of-magnitude regressions such as a lost index, a reintroduced
 * full scan or a synchronous write on the hot path, not to police a few milliseconds of drift
 * (see .opencode/skills/unit-tests/SKILL.md).
 */
export const budget = (
  result: BenchmarkResult,
  limits: { readonly medianWallMs?: number; readonly p95WallMs?: number; readonly medianCpuMs?: number },
) => {
  const exceeded = [
    limits.medianWallMs !== undefined && result.medianWallMs > limits.medianWallMs
      ? `medianWallMs ${result.medianWallMs} > ${limits.medianWallMs}`
      : undefined,
    limits.p95WallMs !== undefined && result.p95WallMs > limits.p95WallMs
      ? `p95WallMs ${result.p95WallMs} > ${limits.p95WallMs}`
      : undefined,
    limits.medianCpuMs !== undefined && result.medianCpuMs > limits.medianCpuMs
      ? `medianCpuMs ${result.medianCpuMs} > ${limits.medianCpuMs}`
      : undefined,
  ].filter((entry) => entry !== undefined)
  if (exceeded.length === 0) return
  throw new Error(`${result.scenario} exceeded budget: ${exceeded.join(", ")}`)
}

/**
 * Runs one effect repeatedly and prints a single JSON line with count, median/p95 wall ms and CPU ms.
 * Setup belongs outside the loop; only `run` and `verify` are timed. Timings alone are a probe;
 * call `budget` when a scenario needs a regression gate.
 */
export const benchmark = <A, E, R>(scenario: string, options: BenchmarkOptions<A, E, R>) =>
  Effect.gen(function* () {
    const iterations = options.iterations ?? 9
    const warmup = options.warmup ?? 2
    for (let index = -warmup; index < 0; index++) yield* options.run(index).pipe(Effect.asVoid)
    const wall: number[] = []
    const cpu: number[] = []
    for (let index = 0; index < iterations; index++) {
      const before = process.cpuUsage()
      const started = performance.now()
      const value = yield* options.run(index)
      wall.push(performance.now() - started)
      const used = process.cpuUsage(before)
      cpu.push((used.user + used.system) / 1000)
      if (options.verify) options.verify(value, index)
    }
    const result: BenchmarkResult = {
      scenario,
      count: iterations,
      warmup,
      medianWallMs: percentile(wall, 0.5),
      p95WallMs: percentile(wall, 0.95),
      medianCpuMs: percentile(cpu, 0.5),
      p95CpuMs: percentile(cpu, 0.95),
    }
    console.log(JSON.stringify(result))
    return result
  })
