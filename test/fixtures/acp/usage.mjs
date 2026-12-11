import { createInterface } from "node:readline"

const sessionId = "opaque:remote/session"
const send = (payload) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`)
const reply = (id, result) => send({ id, result })
let heldPrompt
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === "initialize") {
    reply(id, { protocolVersion: 1, _meta: { steering: { supported: true } } })
  } else if (method === "session/new") {
    reply(id, {
      sessionId,
      models: {
        currentModelId: "fixture-model",
        availableModels: [{ modelId: "fixture-model", name: "Fixture" }],
      },
    })
  } else if (method === "session/prompt") {
    const text = params.prompt[0].text
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: 700,
          size: 1000,
          cost: { amount: 5, currency: "USD" },
        },
      },
    })
    if (text === "hold") heldPrompt = id
    else if (text === "steer") {
      reply(heldPrompt, {
        stopReason: "end_turn",
        usage: {
          inputTokens: 90,
          outputTokens: 10,
          cachedReadTokens: 30,
          thoughtTokens: 4,
          totalTokens: 100,
        },
        cost: { amount: 0.25, currency: "USD" },
      })
      reply(id, {
        stopReason: "end_turn",
        usage: {
          inputTokens: 7,
          outputTokens: 3,
          cachedReadTokens: 10,
          cachedWriteTokens: 2,
          thoughtTokens: 4,
          totalTokens: 26,
        },
        cost: { amount: 0.2, currency: "EUR" },
      })
    } else if (text === "cost only") {
      reply(id, {
        stopReason: "max_tokens",
        cost: { amount: 0.1, currency: "USD" },
      })
    } else {
      reply(id, { stopReason: "end_turn" })
    }
  }
})
