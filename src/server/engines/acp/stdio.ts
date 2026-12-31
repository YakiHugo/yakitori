import { EngineRpcError, EngineStdioConnection } from "../stdio.ts"
import type { AcpCommand } from "./child-process.ts"

export type { AcpCommand } from "./child-process.ts"

export class AcpRpcError extends EngineRpcError {}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected an ACP object")
  }
  return value as Record<string, unknown>
}

export class AcpStdioConnection extends EngineStdioConnection {
  readonly #authenticationRequiredHint: string | undefined

  constructor(
    command: AcpCommand,
    handlers: ConstructorParameters<typeof EngineStdioConnection>[1] & {
      authenticationRequiredHint?: string
    },
  ) {
    super(command, handlers, "acp")
    this.#authenticationRequiredHint = handlers.authenticationRequiredHint
  }

  async disposeRemoteSession(
    sessionId: string,
    close: boolean | undefined,
    remove: boolean | undefined,
  ) {
    for (const method of [
      ...(close ? ["session/close"] : []),
      ...(remove ? ["session/delete"] : []),
    ]) {
      try {
        await this.request(method, { sessionId }, 3_000)
      } catch (error) {
        // Cleanup RPCs must not mask the outcome or prevent the next attempt.
        if (!(error instanceof Error)) throw error
      }
    }
  }

  protected override rpcError(code: number, message: string) {
    const hint = code === -32000 && this.#authenticationRequiredHint
    return new AcpRpcError(code, hint ? `${message} ${hint}` : message)
  }
}
