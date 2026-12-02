import { randomUUID } from "node:crypto"
import { appendFile } from "node:fs/promises"
import { join } from "node:path"
import { createInterface } from "node:readline"

const stage = process.argv[2]
const choices =
  stage === "a-only" ? ["model-a"] : ["model-a", "model-b", "model-c"]
let selected = stage === "default-c" ? "model-c" : "model-a"
const configOptions = () => [
  {
    id: "model",
    name: "Model",
    type: "select",
    category: "model",
    currentValue: selected,
    options: choices.map((value) => ({ name: value, value })),
  },
]
const cwd = process.env.ACP_HISTORY_CWD
const send = (frame) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)
const announceModels = (sessionId) =>
  send({
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "config_option_update",
        configOptions: configOptions(),
      },
    },
  })
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) continue
  let result
  switch (method) {
    case "initialize":
      result = {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "fixture" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {} },
        },
      }
      break
    case "session/list":
      result = {
        sessions: [
          { sessionId: "existing", cwd, title: "Original conversation" },
        ],
      }
      break
    case "session/new": {
      const sessionId = randomUUID()
      announceModels(sessionId)
      result = { sessionId }
      break
    }
    case "session/load":
      result = { configOptions: configOptions() }
      break
    case "session/resume":
      announceModels(params.sessionId)
      result = {}
      break
    case "session/set_config_option":
      if (params.configId !== "model" || !choices.includes(params.value)) {
        send({ id, error: { code: -32602, message: "Unknown model" } })
        continue
      }
      selected = params.value
      result = { configOptions: configOptions() }
      break
    case "session/prompt":
      await appendFile(
        join(cwd, "model-prompts.jsonl"),
        `${JSON.stringify([params.prompt[0].text, selected])}\n`,
      )
      if (params.prompt[0].text === "engine-notice") {
        selected = "model-a"
        announceModels(params.sessionId)
      }
      result = { stopReason: "end_turn" }
      break
    default:
      send({ id, error: { code: -32601, message: "Unknown method" } })
      continue
  }
  send({ id, result })
}
