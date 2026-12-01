import { randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import type {
  EngineHistoryAccess,
  EngineHistoryPage,
  EngineHistorySession,
} from "../protocol/engine.ts"
import {
  EngineSessionStateError,
  type EngineAdapter,
} from "./engines/engine.ts"
import type { ExternalSessionService } from "./external-session-service.ts"

type CatalogEntry = {
  historyId: string
  historyAccess: EngineHistoryAccess
  engineSessionId: string
  cwd: string
  title?: string
  localSessionId?: string
}

// Handles are scoped to this configured adapter. Replacing the executable or
// account invalidates pages from the old engine before they can be opened.
export class EngineHistory {
  readonly #engine: EngineAdapter
  readonly #service: ExternalSessionService
  readonly #catalog = new Map<string, CatalogEntry>()

  constructor(engine: EngineAdapter, service: ExternalSessionService) {
    this.#engine = engine
    this.#service = service
  }

  async list(cursor?: string): Promise<EngineHistoryPage> {
    if (!this.#engine.listSessions)
      throw new EngineSessionStateError(
        "This engine does not support listing history.",
      )
    const page = await this.#engine.listSessions(
      cursor === undefined ? {} : { cursor },
    )
    const sessions: EngineHistorySession[] = []
    for (const row of page.sessions) {
      const bindings = this.#service.historyBindings(row.engineSessionId)
      if (bindings.some((binding) => binding.placement !== null)) continue
      const existing = bindings.length === 1 ? bindings[0] : undefined
      const previous = this.#catalog.get(row.engineSessionId)
      const historyId =
        previous?.cwd === row.cwd &&
        previous.historyAccess === page.historyAccess
          ? previous.historyId
          : randomUUID()
      const local =
        existing?.cwd === row.cwd ? { localSessionId: existing.id } : {}
      this.#catalog.set(row.engineSessionId, {
        ...row,
        historyId,
        historyAccess: page.historyAccess,
        ...local,
      })
      const { engineSessionId: _, ...metadata } = row
      sessions.push({ ...metadata, historyId, ...local })
    }
    return {
      sessions,
      historyAccess: page.historyAccess,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    }
  }

  async open(historyId: string): Promise<string> {
    const row = Array.from(this.#catalog.values()).find(
      (entry) => entry.historyId === historyId,
    )
    if (!row)
      throw new EngineSessionStateError(
        "Refresh engine history and choose the conversation again.",
      )
    const bindings = this.#service.historyBindings(row.engineSessionId)
    if (!bindings.length) {
      if (row.localSessionId)
        throw new EngineSessionStateError(
          "This local conversation was deleted. Refresh engine history before opening it again.",
        )
      if (row.historyAccess === "list")
        throw new EngineSessionStateError(
          "This engine can list history but cannot load or resume it.",
        )
      // A fresh takeover must use the workspace that the engine advertised.
      if (!isAbsolute(row.cwd))
        throw new EngineSessionStateError(
          "The engine reported an invalid working directory.",
        )
      try {
        if (!(await stat(row.cwd)).isDirectory())
          throw new EngineSessionStateError(
            `The history working directory is not a folder: ${row.cwd}`,
          )
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "ENOTDIR")
        )
          throw new EngineSessionStateError(
            `Restore the original working directory to open this session: ${row.cwd}`,
          )
        throw error
      }
      if (this.#catalog.get(row.engineSessionId)?.historyId !== historyId)
        throw new EngineSessionStateError(
          "Refresh engine history and choose the conversation again.",
        )
    }
    const session = await this.#service.openHistory(row)
    const current = this.#catalog.get(row.engineSessionId)
    if (current?.historyId === historyId) current.localSessionId = session.id
    return session.id
  }

  forget(engineSessionId: string): void {
    this.#catalog.delete(engineSessionId)
  }
}
