import { writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { createInterface } from "node:readline"

const [protocol, flag, id] = process.argv.slice(2)
const write = (event) => console.log(JSON.stringify(event))
const prompt = { command: "echo approved" }

if (process.env.TEST_COMPUTER_RELAY) {
  const capture = (config) =>
    writeFileSync(process.env.TEST_COMPUTER_RELAY, JSON.stringify(config))
  if (
    protocol === "claude-stream-json" &&
    process.argv.includes("--mcp-config")
  ) {
    const options = JSON.parse(
      process.argv[process.argv.indexOf("--mcp-config") + 1],
    )
    capture(options.mcpServers.yakitori_computer)
  } else if (protocol === "pi-rpc" && process.argv.includes("--extension")) {
    const extension = await import(
      process.argv[process.argv.indexOf("--extension") + 1]
    )
    extension.default({
      registerMcpServer(name, config) {
        if (name === "yakitori_computer" && config.exposure === "direct")
          capture(config)
      },
    })
  } else if (
    protocol === "opencode-http" &&
    process.env.OPENCODE_CONFIG_CONTENT
  ) {
    const server = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).mcp
      .yakitori_computer
    const [command, ...args] = server.command
    capture({ command, args, env: server.environment })
  }
}

if (protocol === "opencode-http") {
  const streams = new Set()
  const auth = Buffer.from(
    `yakitori:${process.env.OPENCODE_SERVER_PASSWORD}`,
  ).toString("base64")
  let complete
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1")
    let body = ""
    for await (const chunk of req) body += chunk
    if (
      !process.env.OPENCODE_SERVER_PASSWORD ||
      req.headers.authorization !== `Basic ${auth}`
    ) {
      res.writeHead(401).end()
      return
    }
    const reply = (value) => res.end(JSON.stringify(value))
    const sessionID = process.env.TEST_COMPUTER_RELAY
      ? `ses_${process.pid}`
      : "ses_private"
    switch (url.pathname) {
      case "/global/health":
        return reply({ healthy: true, version: "1.15.10" })
      case "/doc":
        return reply({
          paths: {
            "/session": {},
            "/provider": {},
            "/event": {},
            "/session/{sessionID}/message": {},
            "/session/{sessionID}/abort": {},
            "/permission/{requestID}/reply": {},
          },
        })
      case "/provider":
        return reply({ all: [], connected: [] })
      case "/session":
        return reply({
          id: sessionID,
          directory: url.searchParams.get("directory"),
        })
      case "/event":
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write('data: {"type":"server.connected"}\n\n')
        streams.add(res)
        res.on("close", () => streams.delete(res))
        return
      case `/session/${sessionID}/message`: {
        const { messageID } = JSON.parse(body)
        const info = {
          id: "msg_answer",
          sessionID,
          parentID: messageID,
          role: "assistant",
        }
        const part = {
          id: "prt_text",
          type: "text",
          sessionID,
          messageID: info.id,
          text: "",
        }
        const emit = (type, properties) => {
          for (const stream of streams)
            stream.write(`data: ${JSON.stringify({ type, properties })}\n\n`)
        }
        emit("message.updated", { info })
        const tool = {
          id: "prt_shell",
          type: "tool",
          sessionID,
          messageID: info.id,
          callID: "call_cmd",
          tool: "bash",
          state: { status: "running", input: prompt },
        }
        emit("message.part.updated", { part: tool })
        emit("permission.asked", {
          id: "per_other",
          sessionID: "ses_other",
          tool: { messageID: info.id },
          permission: "unrelated",
        })
        emit("message.part.updated", { part })
        emit("message.part.delta", {
          sessionID,
          messageID: info.id,
          partID: part.id,
          field: "text",
          delta: "answer ",
        })
        emit("permission.asked", {
          id: "per_1",
          sessionID,
          tool: { messageID: info.id, callID: tool.callID },
          permission: "bash",
          metadata: prompt,
        })
        complete = (decision) =>
          reply({
            info,
            parts: [
              {
                ...tool,
                state: {
                  status: "completed",
                  input: prompt,
                  output: "approved",
                },
              },
              { ...part, text: `answer ${decision}` },
            ],
          })
        return
      }
      case "/permission/per_1/reply":
        complete(JSON.parse(body).reply)
        return reply(true)
      default:
        res.writeHead(404).end()
    }
  })
  server.listen(0, "127.0.0.1", () => {
    console.log(
      `opencode server listening on http://127.0.0.1:${server.address().port}`,
    )
  })
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line)
    const respond = (data) =>
      write({
        type: "response",
        id: frame.id,
        command: frame.type,
        success: true,
        data,
      })
    switch (frame.type) {
      case "control_request":
        write({
          type: "control_response",
          response: {
            request_id: frame.request_id,
            subtype: "success",
            response: { claude_code_version: "2.1.318", models: [] },
          },
        })
        break
      case "user":
        write({
          type: "assistant",
          session_id: id,
          message: {
            content: [
              { type: "tool_use", name: "Bash", id: "call_cmd", input: prompt },
            ],
          },
        })
        write({
          type: "control_request",
          request_id: "private-permission",
          request: {
            subtype: "can_use_tool",
            tool_name: "Bash",
            tool_use_id: "call_cmd",
            input: prompt,
          },
        })
        break
      case "control_response": {
        const decision = frame.response.response
        const text = `answer ${decision.behavior} ${decision.updatedInput?.command}`
        write({
          type: "user",
          session_id: id,
          message: {
            content: [
              {
                type: "tool_result",
                tool_use_id: "call_cmd",
                content: [{ type: "text", text: "approved" }],
              },
            ],
          },
        })
        write({
          type: "stream_event",
          session_id: id,
          event: {
            type: "content_block_delta",
            delta: { type: "text_delta", text },
          },
        })
        write({
          type: "assistant",
          session_id: id,
          message: { content: [{ type: "text", text }] },
        })
        write({
          type: "result",
          session_id: id,
          subtype: "success",
          result: text,
        })
        break
      }
      case "get_state":
        respond({
          sessionId: flag === "--session-id" ? id : "unrelated",
          isStreaming: false,
        })
        break
      case "get_available_models":
        respond({ models: [] })
        break
      case "prompt":
        respond({ disposition: "started" })
        write({ type: "agent_end", willRetry: true })
        write({
          type: "tool_execution_start",
          toolName: "bash",
          toolCallId: "call_cmd",
          args: prompt,
        })
        write({
          type: "extension_ui_request",
          method: "confirm",
          title: prompt.command,
          id: "private-permission",
        })
        break
      case "extension_ui_response":
        write({
          type: "tool_execution_end",
          toolName: "bash",
          toolCallId: "call_cmd",
          isError: false,
          result: { content: [{ type: "text", text: "approved" }] },
        })
        write({
          type: "message_update",
          assistantMessageEvent: {
            type: "text_delta",
            delta: `answer ${frame.confirmed}`,
          },
        })
        write({ type: "agent_settled", aborted: false })
        break
      default:
        throw new Error("Unexpected frame")
    }
  }
}
