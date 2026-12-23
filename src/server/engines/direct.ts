import type { AcpConfigControl } from "../../protocol/acp-config.ts"
import type { EngineEvent, EngineInput } from "./engine.ts"

export function promptText(input: EngineInput) {
  return [
    input.sidePromptPrefix,
    ...(input.content?.references ?? []).map(
      (ref) => `Quoted for reference:\n${ref.comment ?? ""}\n${ref.text}`,
    ),
    input.text,
  ]
    .filter(Boolean)
    .join("\n\n")
}

export function initialView(
  controls: readonly AcpConfigControl[],
): EngineEvent {
  const model = controls[0]
  return {
    type: "session.update",
    update: {
      sessionUpdate: "session_initialized",
      promptCapabilities: {},
      ...(model && {
        models: {
          currentModelId: model.value,
          availableModels: model.options.map(({ label, value }) => ({
            name: label,
            modelId: value,
          })),
        },
      }),
    },
  }
}
