import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

const sessionId = "fixture-catalog-session"
let model = "fast"
const send = (frame) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`)
const option = (value) => ({ value, name: value })
const controls = () => {
  const thoughtLevel = model === "fast" ? "low" : "high"
  return [
    {
      id: "model",
      type: "select",
      category: "model",
      name: "Model",
      currentValue: model,
      options: ["fast", "slow"].map(option),
    },
    {
      id: "thought_level",
      type: "select",
      name: "Reasoning effort",
      currentValue: thoughtLevel,
      options: [option(thoughtLevel)],
    },
  ]
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  if (process.env.ACP_CATALOG_TRACE)
    appendFileSync(
      process.env.ACP_CATALOG_TRACE,
      `${JSON.stringify([method, params])}\n`,
    )
  const reply = (result) => send({ id, result })
  const update = (update) =>
    send({ method: "session/update", params: { sessionId, update } })
  switch (method) {
    case "initialize":
      reply({
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.0" },
        agentCapabilities: {
          sessionCapabilities: { resume: {}, close: {}, delete: {}, list: {} },
        },
      })
      break
    case "session/list":
      reply(
        params.cursor === "older"
          ? {
              sessions: [
                { sessionId: "old", cwd: process.cwd(), title: "Older" },
              ],
            }
          : {
              sessions: [{ sessionId, cwd: process.cwd(), title: "Recent" }],
              nextCursor: "older",
            },
      )
      break
    case "session/new":
      reply({ sessionId })
      update({
        sessionUpdate: "config_option_update",
        configOptions: controls(),
      })
      update({
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "status", description: "Status" }],
      })
      break
    case "session/resume":
      await delay(80)
      reply({ configOptions: controls() })
      break
    case "session/set_config_option":
      model = params.value
      reply({ configOptions: controls() })
      break
    case "session/close":
    case "session/delete":
      reply({})
      break
    case "session/prompt":
      reply({ stopReason: "end_turn" })
      break
    default:
      send({ id, error: { code: -32601, message: "Unknown method" } })
  }
}
