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

  protected override rpcError(code: number, message: string) {
    const hint = code === -32000 && this.#authenticationRequiredHint
    return new AcpRpcError(code, hint ? `${message} ${hint}` : message)
  }
}
