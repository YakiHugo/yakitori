import { appendFileSync, readFileSync, statSync } from "node:fs"
import { createInterface } from "node:readline"

const trace = process.env.REVIEW_TRACE
const stage = process.argv[2]
const sessionId = "temporary-review"
let model = "small"
let effort = "low"
const option = (value) => ({ value, name: value })
function select(id, category, currentValue, values) {
  return {
    id,
    category,
    type: "select",
    name: id,
    currentValue,
    options: values.map(option),
  }
}
const configOptions = () => [
  select("brain", "model", model, ["small", "flagship"]),
  select(
    "depth",
    "thought_level",
    effort,
    model === "small" ? ["low"] : ["low", "high"],
  ),
  select(
    "approval",
    "mode",
    stage === "unsafe-mode" ? "full-access" : "default",
    ["default", "full-access"],
  ),
]
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const update = (data, target = sessionId) =>
  send({
    method: "session/update",
    params: { sessionId: target, update: data },
  })
const text = (value, target) =>
  update(
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: value },
    },
    target,
  )

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  appendFileSync(
    trace,
    `${JSON.stringify({
      method,
      params,
      cwd: process.cwd(),
      pid: process.pid,
      mode: statSync(".").mode & 0o777,
    })}\n`,
  )
  const reply = (result) => send({ id, result })
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { list: {}, close: {}, delete: {} },
        },
      })
      break
    case "session/list": {
      const records = readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
      const cwd = records.find((record) => record.method === "session/new").cwd
      reply({
        sessions: [
          { sessionId, cwd },
          {
            sessionId: "original",
            cwd: process.cwd(),
            title: "Existing conversation",
          },
        ],
      })
      break
    }
    case "session/new":
      if (stage === "legacy") {
        reply({
          sessionId,
          models: {
            currentModelId: "small",
            availableModels: ["small", "flagship"].map((modelId) => ({
              modelId,
              name: modelId,
            })),
          },
        })
        break
      }
      update({
        sessionUpdate: "config_option_update",
        configOptions: configOptions(),
      })
      text("startup")
      reply({ sessionId })
      break
    case "session/set_model":
      model = params.modelId
      reply({})
      break
    case "session/set_config_option":
      if (params.configId === "brain") model = params.value
      if (params.configId === "depth" && stage !== "ignore-effort")
        effort = params.value
      if (params.configId === "depth" && stage === "reset-model")
        model = "small"
      reply({ configOptions: configOptions() })
      break
    case "session/prompt":
      if (stage === "hang") break
      if (stage === "rpc-error") {
        send({
          id,
          error: { code: -32603, message: "Private details from the engine" },
        })
        break
      }
      if (stage === "permission" || stage === "write") {
        send({
          id: "callback",
          method:
            stage === "write"
              ? "fs/write_text_file"
              : "session/request_permission",
          params: { sessionId },
        })
        break
      }
      if (stage === "tool")
        update({
          sessionUpdate: "tool_call",
          toolCallId: "write",
          kind: "edit",
        })
      if (stage === "drift") {
        model = "small"
        update({
          sessionUpdate: "config_option_update",
          configOptions: configOptions(),
        })
      }
      if (stage === "drift-mode")
        update({
          sessionUpdate: "current_mode_update",
          currentModeId: "bypassPermissions",
        })
      if (stage === "drift-model")
        update({
          sessionUpdate: "current_model_update",
          currentModelId: "small",
        })
      update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "private" },
      })
      text("unrelated", "other-session")
      if (stage === "verdict") {
        text(
          JSON.stringify({
            verdict: "complete",
            reason: `Checked with ${model} ${effort}`,
          }),
        )
      } else if (stage !== "empty") {
        text(model)
        text(` ${effort}`)
      }
      reply({
        stopReason: stage === "refusal" ? "refusal" : "end_turn",
        cost: { amount: 0.01, currency: "USD" },
        usage: {
          inputTokens: 12,
          outputTokens: 5,
          cachedReadTokens: 3,
          totalTokens: 17,
        },
      })
      break
    case "session/close":
    case "session/delete":
      if (stage === "cleanup-error") {
        send({ id, error: { code: -32603, message: "Session already gone" } })
        break
      }
      reply({})
      break
    default:
      send({ id, error: { code: -32601, message: "Unknown method" } })
  }
}
