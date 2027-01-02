import type { DatabaseSync } from "node:sqlite"
import type { ThreadMetadata } from "../core/rollout.ts"
import { PersistContext, type ThreadStore } from "../core/thread-store.ts"
import { isMateId, type MateKernel, type MateRevision } from "../mates/index.ts"
import type { MateModeState, MateWorkMode } from "../protocol/mate-mode.ts"
import { isDelegatedSession } from "./session-collaboration.ts"
import { isUserSession } from "./session-navigation.ts"
import { conflict } from "./thread-handler-errors.ts"

export function createSessionMateMode(options: {
  database: DatabaseSync
  store: ThreadStore
  mateKernel: MateKernel
  changed(): void
  isRestricted(id: string): boolean
  isBusy(id: string): boolean
  withLock<T>(id: string, run: () => Promise<T>): Promise<T>
}) {
  const { database, store, mateKernel } = options
  // Only explicit opt-ins have rows. Forking history or copying session
  // metadata cannot carry a mode into a new conversation.
  database.exec(`CREATE TABLE IF NOT EXISTS super_agent_sessions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE
  ) STRICT`)

  async function resolveMateWork(
    metadata: ThreadMetadata,
  ): Promise<{ profile: MateRevision; mode: MateWorkMode } | undefined> {
    const { id, mateId, mateRevisionId } = metadata
    if (
      !mateId ||
      !isMateId(mateId) ||
      !mateRevisionId ||
      metadata.placement === "side" ||
      metadata.parentThreadId !== undefined ||
      !isUserSession(metadata) ||
      metadata.metadata?.automationId !== undefined ||
      isDelegatedSession(database, id)
    )
      return undefined
    const { mate } = await mateKernel.readMate({ mateId })
    if (
      mate?.id !== mateId ||
      mate.currentRevision.id !== mateRevisionId ||
      options.isRestricted(id)
    )
      return undefined
    const enabled = database
      .prepare("SELECT 1 FROM super_agent_sessions WHERE session_id=?")
      .get(id)
    return {
      profile: mate.currentRevision,
      mode: enabled ? "super_agent" : "normal",
    }
  }

  async function access(
    id: string,
    mode?: MateWorkMode,
  ): Promise<MateModeState> {
    // Includes staged sessions, unlike the durable session directory.
    const metadata = await store.readThreadMetadata(id)
    const work = metadata && (await resolveMateWork(metadata))
    if (!work) {
      if (mode !== undefined)
        throw conflict("Mate mode is unavailable for this conversation.")
      return { available: false, mode: "normal" }
    }
    if (mode !== undefined && options.isBusy(id))
      throw conflict(
        "Wait for the active turn to finish before changing Mate mode.",
      )
    if (mode !== undefined && mode !== work.mode) {
      if (mode === "super_agent") {
        await store.persistThread(id, PersistContext.MateModeSet)
        database.prepare("INSERT INTO super_agent_sessions VALUES (?)").run(id)
      } else {
        database
          .prepare("DELETE FROM super_agent_sessions WHERE session_id=?")
          .run(id)
      }
      options.changed()
    }
    return {
      available: true,
      mode: mode ?? work.mode,
      mateName: work.profile.name,
    }
  }

  return {
    resolveMateWork,
    mateMode: (id: string, mode?: MateWorkMode) =>
      mode === undefined
        ? access(id)
        : options.withLock(id, () => access(id, mode)),
  }
}
