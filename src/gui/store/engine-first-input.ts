import { isJsonObject } from "../../protocol/json.ts"
import { type InputContent, isInputContent } from "../../protocol/user-input.ts"

export type EngineFirstInput = Readonly<{
  createId: string
  inputId: string
  content: InputContent
  mode?: "auto" | "queue"
}>

// The destination groups recovery offers. Only the submission owns the two
// request IDs, including when multiple creates for one destination overlap.
export function firstInputScope(
  apiBase: string,
  engineId: string,
  projectId?: string,
  cwd?: string,
) {
  return `yakitori.engineFirstInput:${JSON.stringify([apiBase, engineId, projectId, cwd])}:`
}

const creating = new Set<string>()

export function beginFirstInput(scope: string, input: EngineFirstInput) {
  sessionStorage.setItem(scope + input.createId, JSON.stringify(input))
  creating.add(input.createId)
}

export function forgetFirstInput(scope: string, createId: string) {
  sessionStorage.removeItem(scope + createId)
}

export function finishFirstInput(createId: string) {
  creating.delete(createId)
}

export function recoverableFirstInputs(scope: string): EngineFirstInput[] {
  const inputs: EngineFirstInput[] = []
  for (let i = 0; i < sessionStorage.length; i++) {
    const key = sessionStorage.key(i)
    if (!key?.startsWith(scope)) continue
    const createId = key.slice(scope.length)
    if (creating.has(createId)) continue
    let value: unknown
    try {
      value = JSON.parse(sessionStorage.getItem(key) ?? "null")
    } catch (error) {
      if (error instanceof SyntaxError) continue
      throw error
    }
    if (
      isJsonObject(value) &&
      value.createId === createId &&
      createId.startsWith("request_") &&
      typeof value.inputId === "string" &&
      value.inputId.startsWith("request_") &&
      isInputContent(value.content) &&
      (value.mode === undefined ||
        value.mode === "auto" ||
        value.mode === "queue")
    )
      inputs.push({
        createId,
        inputId: value.inputId,
        content: value.content,
        ...(value.mode === undefined ? {} : { mode: value.mode }),
      })
  }
  return inputs
}
