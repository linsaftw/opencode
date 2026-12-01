import path from "path"
import { readJson, writeJsonAtomic } from "./util/persistence"

export type SessionState = {
  pinned: string[]
  last?: string
}

export function sessionStatePath(state: string) {
  return path.join(state, "session.json")
}

export async function readSessionState(state: string): Promise<SessionState> {
  const value = await readJson<unknown>(sessionStatePath(state)).catch(() => undefined)
  if (!value || typeof value !== "object") return { pinned: [] }
  const record = value as Record<string, unknown>
  return {
    pinned: Array.isArray(record.pinned)
      ? record.pinned.filter((item): item is string => typeof item === "string")
      : [],
    last: typeof record.last === "string" ? record.last : undefined,
  }
}

// The TUI and mini share this file for independent fields, so a write keeps what the other
// one stored rather than replacing it with this process's view.
export async function writeLastSession(state: string, sessionID: string | undefined) {
  const file = sessionStatePath(state)
  const current = await readJson<Record<string, unknown>>(file).catch(
    () => ({}) as Record<string, unknown>,
  )
  if (current.last === sessionID) return
  const next = { ...current, last: sessionID }
  if (sessionID === undefined) delete next.last
  await writeJsonAtomic(file, next)
}
