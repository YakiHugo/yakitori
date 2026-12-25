import {
  modelControls,
  required,
  row,
  rows,
  type DirectConnection,
  type DirectTurn,
} from "../direct.ts"
import type { CliPipe } from "./pipe.ts"

export async function initializePi(pipe: CliPipe) {
  const state = await pipe.request("get_state")
  if (state.isStreaming !== false || typeof state.sessionId !== "string")
    throw new Error("Expected an idle Pi RPC session.")
  const models = rows((await pipe.request("get_available_models")).models).map(
    (model) => {
      const provider = required(model.provider)
      const modelId = required(model.id)
      return {
        provider,
        modelId,
        value: `${provider}/${modelId}`,
        label: String(model.name ?? modelId),
      }
    },
  )
  const selected = state.model ? row(state.model) : undefined
  const current = selected ? `${selected.provider}/${selected.id}` : undefined
  return {
    sessionId: required(state.sessionId),
    models,
    controls: modelControls(
      models.map(({ value, label }) => ({ value, label })),
      current,
    ),
  }
}

export function piSession(
  pipe: CliPipe,
  info: Awaited<ReturnType<typeof initializePi>>,
): DirectConnection {
  let active: DirectTurn | undefined
  let failure: string | undefined
  let streamed = false
  pipe.onEnd = (error) => active?.end("disconnected", error.message)
  pipe.onEvent = (event) => {
    if (event.type === "extension_ui_request") {
      const id = required(event.id)
      const reply = { type: "extension_ui_response", id }
      if (active && event.method === "confirm" && event.title) {
        active.ask(
          id,
          [event.title, event.message].filter(Boolean).join("\n"),
          async (confirmed) => {
            pipe.write({ ...reply, confirmed })
          },
        )
      } else if (
        ["select", "input", "editor", "confirm"].includes(String(event.method))
      ) {
        pipe.write({ ...reply, cancelled: true })
      }
      return
    }
    if (!active) return
    switch (event.type) {
      case "message_start":
        streamed = false
        break
      case "message_update": {
        const delta = row(event.assistantMessageEvent)
        if (delta.type === "text_delta") {
          streamed = true
          active.text(delta.delta)
        } else if (delta.type === "thinking_delta")
          active.text(delta.delta, true)
        break
      }
      case "message_end": {
        const message = row(event.message)
        if (message.role !== "assistant") return
        failure =
          message.stopReason === "error"
            ? String(message.errorMessage ?? "Pi failed.")
            : undefined
        if (!streamed && Array.isArray(message.content))
          for (const block of rows(message.content))
            if (block.type === "text") active.text(block.text)
        break
      }
      case "tool_execution_start":
        active.tool(required(event.toolCallId), "in_progress", {
          name: required(event.toolName),
          input: event.args,
        })
        break
      case "tool_execution_end":
        active.tool(
          required(event.toolCallId),
          event.isError ? "failed" : "completed",
          {
            name: required(event.toolName),
            output:
              event.result && typeof event.result === "object"
                ? row(event.result).content
                : event.result,
          },
        )
        break
      // Pi can start a retry or compaction after agent_end.
      case "agent_settled":
        active.end(
          event.aborted ? "cancelled" : failure ? "failed" : "completed",
          failure,
        )
        active = undefined
        break
    }
  }
  return {
    engineSessionId: info.sessionId,
    controls: info.controls,
    connected: () => pipe.connected,
    start(turn, message) {
      active = turn
      failure = undefined
      void pipe.request("prompt", { message }).then(
        (result) => {
          if (result.disposition === "handled" && active === turn) {
            active = undefined
            turn.end("completed")
          }
        },
        (error: unknown) => {
          if (active === turn) active = undefined
          turn.end("failed", String(error))
        },
      )
    },
    async select(value) {
      const model = info.models.find((item) => item.value === value)
      if (!model) throw new Error("Unknown Pi model.")
      await pipe.request("set_model", {
        provider: model.provider,
        modelId: model.modelId,
      })
    },
    async cancel() {
      await pipe.request("abort")
    },
    close: () => pipe.close(),
  }
}
