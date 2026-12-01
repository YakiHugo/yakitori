import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { EngineSessionStateError } from "./engines/engine.ts"
import type { ExternalAppSession } from "./external-session-journal.ts"

// ACP session/new has no idempotency key. Persist the intent immediately before
// binding. A failed connection or local validation can still be retried.
export class ExternalSessionCreation {
  readonly #pending = new Map<
    string,
    { params: string; result: Promise<ExternalAppSession> }
  >()
  readonly #database: DatabaseSync
  readonly #engineId: string

  constructor(database: DatabaseSync, engineId: string) {
    this.#database = database
    this.#engineId = engineId
  }

  create(
    scope: string,
    requestId: string | undefined,
    params: string,
    read: (id: string) => ExternalAppSession | undefined,
    bind: (id: string, recordIntent: () => void) => Promise<ExternalAppSession>,
  ): Promise<ExternalAppSession> {
    if (!requestId) return bind(`session_${randomUUID()}`, () => {})
    const key = JSON.stringify([scope, requestId])
    const pending = this.#pending.get(key)
    if (pending) {
      if (params !== pending.params)
        throw new EngineSessionStateError(
          "External session creation request conflict.",
        )
      return pending.result
    }
    const prior = this.#database
      .prepare(
        "SELECT session_id, params FROM external_creations WHERE engine_id = ? AND scope = ? AND request_id = ?",
      )
      .get(this.#engineId, scope, requestId)
    if (prior) {
      if (prior.params === null)
        throw new EngineSessionStateError("External session was deleted.")
      if (params !== prior.params)
        throw new EngineSessionStateError(
          "External session creation request conflict.",
        )
      const session = read(String(prior.session_id))
      if (session) return Promise.resolve(session)
      throw new EngineSessionStateError(
        "External session creation outcome is unknown.",
      )
    }
    const id = `session_${randomUUID()}`
    const result = bind(id, () => {
      this.#database
        .prepare(
          "INSERT INTO external_creations (engine_id, scope, request_id, session_id, params) VALUES (?, ?, ?, ?, ?)",
        )
        .run(this.#engineId, scope, requestId, id, params)
    }).finally(() => this.#pending.delete(key))
    this.#pending.set(key, { params, result })
    return result
  }
}
