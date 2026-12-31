import {
  modelControls,
  required,
  row,
  rows,
  type DirectConnection,
  type DirectTurn,
  type Row,
} from "../direct.ts"
import type { CliPipe } from "./pipe.ts"

export async function initializeClaude(pipe: CliPipe) {
  const info = await pipe.request("initialize")
  const options = rows(info.models).map((model) => ({
    label: required(model.displayName),
    value: required(model.value),
  }))
  return {
    agentVersion: required(info.claude_code_version),
    controls: modelControls(options),
  }
}

export function claudeSession(
  pipe: CliPipe,
  engineSessionId: string,
  controls: DirectConnection["controls"],
): DirectConnection {
  let active: DirectTurn | undefined
  let interrupted = false
  let streamed = false
  let output = false

  function permission(event: Row) {
    const request = row(event.request)
    const key = required(event.request_id)
    const reply = (response: Row) =>
      pipe.write({
        type: "control_response",
        response: { subtype: "success", request_id: key, response },
      })
    const deny = { behavior: "deny", message: "Permission declined." }
    if (request.subtype !== "can_use_tool") {
      pipe.write({
        type: "control_response",
        response: {
          subtype: "error",
          request_id: key,
          error: "Unsupported control request.",
        },
      })
      return
    }
    if (
      !active ||
      interrupted ||
      request.tool_name === "AskUserQuestion" ||
      request.tool_name === "ExitPlanMode"
    )
      return reply(deny)
    const input = row(request.input)
    const name = required(request.tool_name)
    active.ask(
      key,
      `${name}\n${JSON.stringify(input, null, 2)}`,
      async (allow) => {
        reply(allow ? { behavior: "allow", updatedInput: input } : deny)
      },
      typeof request.tool_use_id === "string" && request.tool_use_id.trim()
        ? { key: request.tool_use_id, name, input }
        : undefined,
    )
  }

  pipe.onEnd = (error) => active?.end("disconnected", error.message)
  pipe.onEvent = (event) => {
    if (event.session_id && event.session_id !== engineSessionId)
      throw new Error("Claude Code returned a different session.")
    if (event.type === "control_request") return permission(event)
    if (!active) return
    if (event.type === "control_cancel_request")
      return active.expire(required(event.request_id))
    if (event.parent_tool_use_id) return
    if (event.type === "stream_event") {
      const frame = row(event.event)
      if (frame.type !== "content_block_delta") return
      const delta = row(frame.delta)
      if (delta.type === "text_delta") {
        active.text(delta.text)
        streamed = output = true
      } else if (delta.type === "thinking_delta")
        active.text(delta.thinking, true)
    } else if (event.type === "assistant" || event.type === "user") {
      const content = row(event.message).content
      if (!Array.isArray(content)) return
      for (const block of rows(content)) {
        if (block.type === "text" && event.type === "assistant" && !streamed) {
          active.text(block.text)
          output = true
        }
        if (block.type === "tool_use")
          active.tool(required(block.id), "in_progress", {
            name: required(block.name),
            input: block.input,
          })
        if (block.type === "tool_result")
          active.tool(
            required(block.tool_use_id),
            block.is_error ? "failed" : "completed",
            { output: block.content },
          )
      }
      if (event.type === "assistant") streamed = false
    } else if (event.type === "result") {
      const turn = active
      active = undefined
      if (interrupted) turn.end("cancelled")
      else if (event.is_error || event.subtype !== "success")
        turn.end(
          "failed",
          String(event.result ?? event.errors ?? event.subtype),
        )
      else {
        if (!output) turn.text(event.result)
        turn.end("completed")
      }
    }
  }
  return {
    engineSessionId,
    controls,
    connected: () => pipe.connected,
    start(turn, text) {
      active = turn
      interrupted = streamed = output = false
      pipe.write({
        type: "user",
        session_id: engineSessionId,
        parent_tool_use_id: null,
        message: { role: "user", content: text },
      })
    },
    async select(model) {
      await pipe.request("set_model", { model })
    },
    async cancel() {
      interrupted = true
      await pipe.request("interrupt")
    },
    close: () => pipe.close(),
  }
}
