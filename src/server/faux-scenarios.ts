import { ModelStopReason, type StreamFn } from "../runtime/index.ts"

export function createFauxScenarioStream(scenario: string): StreamFn {
  if (!["text", "file", "command", "error"].includes(scenario)) {
    throw new Error(
      `Unknown YAKITORI_FAUX_SCENARIO "${scenario}". Use text|file|command|error.`,
    )
  }

  let toolCallSequence = 0
  return async function* (request) {
    if (scenario === "text") {
      yield { type: "reasoning_delta", text: "Preparing a concise reply." }
      yield { type: "delta", text: "Hel" }
      yield { type: "delta", text: "lo from faux." }
      yield {
        type: "response",
        response: {
          content: [
            { type: "reasoning", text: "Preparing a concise reply." },
            { type: "text", text: "Hello from faux." },
          ],
          stopReason: ModelStopReason.EndTurn,
          // Dev-mode fixture usage so the composer's context indicator and
          // token_count records exercise the real event path.
          usage: {
            inputTokens: 1_240,
            outputTokens: 42,
            activeContextTokens: 1_282,
          },
        },
      }
      return
    }
    if (scenario === "error") {
      yield {
        type: "failure",
        failure: {
          kind: "provider_error",
          stage: "model_event",
          provider: "faux",
          wireApi: "faux",
          providerCode: "faux_error",
          message: "Scripted provider error.",
        },
      }
      return
    }
    if (request.messages.at(-1)?.role === "tool") {
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [
            {
              type: "text",
              text:
                scenario === "file"
                  ? "Read README.md via faux tool loop."
                  : "Command finished.",
            },
          ],
        },
      }
      return
    }

    toolCallSequence += 1
    yield {
      type: "response",
      response: {
        stopReason: ModelStopReason.ToolUse,
        content: [
          scenario === "file"
            ? {
                type: "tool_call",
                id: `tool_read_${toolCallSequence}`,
                name: "read_file",
                input: { path: "README.md" },
              }
            : {
                type: "tool_call",
                id: `tool_cmd_${toolCallSequence}`,
                name: "exec_command",
                input: { cmd: "echo faux-command" },
              },
        ],
      },
    }
  }
}
