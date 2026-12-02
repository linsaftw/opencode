import { DateTime, Schema } from "effect"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"
import { AbsolutePath, RelativePath } from "../schema.js"
import { SessionCwdStore } from "./cwd-store.js"
import { SessionSchema } from "./schema.js"
import { SessionTable } from "./sql.js"
import { PersistedRevert } from "@opencode/schema/session-revert"
import { Money } from "@opencode/schema/money"

const decodeRevert = Schema.decodeUnknownSync(PersistedRevert)

/**
 * The only `session_v2` columns `fromRow` reads. Queries that decode an Info select exactly these,
 * so the row never carries the legacy `summary_diffs` JSON, `slug`, `version`, `share_url`, the
 * summary counters, or the execution-claim bookkeeping. `slug` and `version` are write-only for the
 * projector; the summary columns are a V1 migration artifact.
 */
export const columns = {
  id: SessionTable.id,
  project_id: SessionTable.project_id,
  title: SessionTable.title,
  parent_id: SessionTable.parent_id,
  fork_session_id: SessionTable.fork_session_id,
  fork_boundary: SessionTable.fork_boundary,
  agent: SessionTable.agent,
  model: SessionTable.model,
  cost: SessionTable.cost,
  tokens_input: SessionTable.tokens_input,
  tokens_output: SessionTable.tokens_output,
  tokens_reasoning: SessionTable.tokens_reasoning,
  tokens_cache_read: SessionTable.tokens_cache_read,
  tokens_cache_write: SessionTable.tokens_cache_write,
  directory: SessionTable.directory,
  workspace_id: SessionTable.workspace_id,
  path: SessionTable.path,
  metadata: SessionTable.metadata,
  permission: SessionTable.permission,
  revert: SessionTable.revert,
  idle_outcome: SessionTable.idle_outcome,
  time_created: SessionTable.time_created,
  time_updated: SessionTable.time_updated,
  time_busy: SessionTable.time_busy,
  time_idle: SessionTable.time_idle,
  time_viewed: SessionTable.time_viewed,
  time_archived: SessionTable.time_archived,
}

export type Row = {
  readonly [K in keyof typeof columns]: (typeof SessionTable.$inferSelect)[K]
}

export function fromRow(row: Row): SessionSchema.Info {
  return SessionSchema.Info.make({
    id: row.id,
    projectID: row.project_id,
    title: row.title ?? undefined,
    parentID: row.parent_id ?? undefined,
    fork:
      row.fork_session_id && row.fork_boundary
        ? {
            sessionID: row.fork_session_id,
            boundary: row.fork_boundary,
          }
        : undefined,
    agent: row.agent ?? undefined,
    model: row.model
      ? {
          id: Model.ID.make(row.model.id),
          providerID: Provider.ID.make(row.model.providerID),
          variant: Model.VariantID.make(row.model.variant ?? "default"),
        }
      : undefined,
    cost: Money.USD.make(row.cost),
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cache: {
        read: row.tokens_cache_read,
        write: row.tokens_cache_write,
      },
    },
    location: {
      directory: AbsolutePath.make(row.directory),
      workspaceID: row.workspace_id ?? undefined,
    },
    subpath: row.path ? RelativePath.make(row.path) : undefined,
    metadata: SessionCwdStore.readStored(row.metadata).metadata,
    permissions: row.permission ?? undefined,
    revert: row.revert ? decodeRevert(row.revert) : undefined,
    outcome: row.idle_outcome ?? undefined,
    time: {
      created: DateTime.makeUnsafe(row.time_created),
      updated: DateTime.makeUnsafe(row.time_updated),
      busy: row.time_busy === null ? undefined : DateTime.makeUnsafe(row.time_busy),
      idle: row.time_idle === null ? undefined : DateTime.makeUnsafe(row.time_idle),
      viewed: row.time_viewed === null ? undefined : DateTime.makeUnsafe(row.time_viewed),
      archived: row.time_archived === null ? undefined : DateTime.makeUnsafe(row.time_archived),
    },
  })
}
