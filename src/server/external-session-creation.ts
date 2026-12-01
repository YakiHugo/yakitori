import { randomUUID } from "node:crypto"
import type { DatabaseSync } from "node:sqlite"
import { EngineSessionStateError } from "./engines/engine.ts"

export type ExternalSessionCreate = Readonly<{
  cwd: string
  projectId?: string
  title?: string
  requestId?: string
}>

// ACP session/new has no request-id field. Crossing the process boundary once
// leaves a receipt even if the host never learns the remote session identity.
export class ExternalSessionCreation<Session> {
  readonly #pending = new Map<
    string,
    { params: string; result: Promise<Session> }
  >()
  readonly #database: DatabaseSync
  readonly #engineId: string
  constructor(database: DatabaseSync, engineId: string) {
    this.#database = database
    this.#engineId = engineId
  }
  create(
    input: ExternalSessionCreate,
    read: (id: string) => Session | undefined,
    bind: (id: string) => Promise<Session>,
  ): Promise<Session> {
    const id = `session_${randomUUID()}`
    const { requestId } = input
    if (requestId === undefined) return bind(id)
    const params = JSON.stringify([input.cwd, input.projectId, input.title])
    const pending = this.#pending.get(requestId)
    if (pending) {
      if (params !== pending.params)
        throw new EngineSessionStateError(
          "External session creation request conflict.",
        )
      return pending.result
    }
    const prior = this.#database
      .prepare(
        "SELECT session_id,params FROM external_creations WHERE engine_id=? AND scope='' AND request_id=?",
      )
      .get(this.#engineId, requestId)
    if (prior) {
      if (prior.params === null)
        throw new EngineSessionStateError("External session was deleted.")
      if (params !== prior.params)
        throw new EngineSessionStateError(
          "External session creation request conflict.",
        )
      const session = read(String(prior.session_id))
      if (!session)
        throw new EngineSessionStateError(
          "External session creation outcome is unknown.",
        )
      return Promise.resolve(session)
    }
    this.#database
      .prepare(
        "INSERT INTO external_creations(engine_id,scope,request_id,session_id,params) VALUES(?,'',?,?,?)",
      )
      .run(this.#engineId, requestId, id, params)
    const result = bind(id).finally(() => this.#pending.delete(requestId))
    this.#pending.set(requestId, { params, result })
    return result
  }
}
