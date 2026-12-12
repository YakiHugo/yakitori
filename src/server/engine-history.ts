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
import { isGoalReviewDirectory } from "./engines/goal-review.ts"

type CatalogEntry = {
  historyId: string
  historyAccess: EngineHistoryAccess
  engineSessionId: string
  cwd: string
  title?: string
  localSessionId?: string
}

// Bound one explicit refresh even when the engine has a very long history.
const historyRefreshPageLimit = 5
const uncached: EngineHistoryPage = {
  sessions: [],
  historyAccess: "list",
  needsRefresh: true,
}

// Handles are scoped to this configured adapter. Replacing the executable or
// account invalidates pages from the old engine before they can be opened.
export class EngineHistory {
  readonly #engine: EngineAdapter
  readonly #service: ExternalSessionService
  readonly #catalog = new Map<string, CatalogEntry>()
  readonly #cacheGeneration: (() => number) | undefined
  #generation: number | undefined
  #cached: EngineHistoryPage | undefined
  #refreshing: Promise<EngineHistoryPage> | undefined

  constructor(
    engine: EngineAdapter,
    service: ExternalSessionService,
    cacheGeneration?: () => number,
  ) {
    this.#engine = engine
    this.#service = service
    this.#cacheGeneration = cacheGeneration
  }

  #checkGeneration() {
    const generation = this.#cacheGeneration?.()
    if (generation === this.#generation) return
    this.#generation = generation
    this.#cached = undefined
    this.#refreshing = undefined
    this.#catalog.clear()
  }

  async list(cursor?: string, refresh = false): Promise<EngineHistoryPage> {
    this.#checkGeneration()
    if (!this.#cacheGeneration) return this.#fetch(cursor)
    if (!refresh) return this.#cached ?? uncached
    if (this.#refreshing) return this.#refreshing
    const pending = this.#fetch(cursor)
      .then((page) => {
        if (page.needsRefresh) return this.#cached ?? page
        const sessions = new Map(
          (cursor === undefined ? [] : (this.#cached?.sessions ?? [])).map(
            (row) => [row.historyId, row],
          ),
        )
        for (const row of page.sessions) sessions.set(row.historyId, row)
        this.#cached = { ...page, sessions: [...sessions.values()] }
        return this.#cached
      })
      .finally(() => {
        if (this.#refreshing === pending) this.#refreshing = undefined
      })
    this.#refreshing = pending
    return pending
  }

  async #fetch(cursor?: string): Promise<EngineHistoryPage> {
    if (!this.#engine.listSessions)
      throw new EngineSessionStateError(
        "This engine does not support listing history.",
      )
    const generation = this.#generation
    const page = await this.#engine.listSessions({
      ...(cursor === undefined ? {} : { cursor }),
      ...(this.#cacheGeneration ? { pageLimit: historyRefreshPageLimit } : {}),
    })
    this.#checkGeneration()
    if (this.#generation !== generation) return uncached
    const sessions: EngineHistorySession[] = []
    for (const row of page.sessions) {
      if (isGoalReviewDirectory(row.cwd)) continue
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
    this.#checkGeneration()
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
      this.#checkGeneration()
      if (this.#catalog.get(row.engineSessionId)?.historyId !== historyId)
        throw new EngineSessionStateError(
          "Refresh engine history and choose the conversation again.",
        )
    }
    const session = await this.#service.openHistory(row)
    const current = this.#catalog.get(row.engineSessionId)
    if (current?.historyId === historyId) {
      current.localSessionId = session.id
      if (this.#cached)
        this.#cached = {
          ...this.#cached,
          sessions: this.#cached.sessions.map((item) =>
            item.historyId === historyId
              ? { ...item, localSessionId: session.id }
              : item,
          ),
        }
    }
    return session.id
  }

  forget(engineSessionId: string): void {
    const row = this.#catalog.get(engineSessionId)
    this.#catalog.delete(engineSessionId)
    if (this.#cached && row)
      this.#cached = {
        ...this.#cached,
        sessions: this.#cached.sessions.filter(
          ({ historyId }) => historyId !== row.historyId,
        ),
      }
  }
}
