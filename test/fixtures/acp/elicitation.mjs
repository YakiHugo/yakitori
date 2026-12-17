import { createInterface } from "node:readline"

const sessionId = "fixture-session"
const configOptions = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "fixture-model",
    options: [{ value: "fixture-model", name: "Fixture Model" }],
  },
]
let pendingPrompt
let pendingBind
let elicitation
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const reply = (id, result) => send({ id, result })
const end = () => {
  reply(pendingPrompt, { stopReason: "end_turn" })
  pendingPrompt = undefined
}
const url = {
  mode: "url",
  elicitationId: "opaque-login",
  message: "Connect the fixture account.",
  url: "https://example.test/complete?state=private",
}
const form = {
  mode: "form",
  message: "Choose a drink.",
  requestedSchema: {
    type: "object",
    properties: {
      q1: {
        type: "string",
        oneOf: [
          { const: "1", title: "Tea" },
          { const: "2", title: "Coffee" },
        ],
      },
      q1_other: { type: "string", title: "Other" },
    },
  },
}
const ask = (id, params) =>
  send({ id, method: "elicitation/create", params: { sessionId, ...params } })

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line)
  if (m.method === "initialize") {
    elicitation = m.params.clientCapabilities.elicitation
    reply(m.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true },
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.16" },
    })
  } else if (m.method === "session/new" || m.method === "session/load") {
    if (process.argv[2] === "during-bind") {
      if (!elicitation?.form || !elicitation.url) process.exit(12)
      pendingBind = m.id
      ask("before-bind", form)
    } else reply(m.id, { sessionId, configOptions })
  } else if (m.id === "before-bind") {
    if (m.result?.action !== "cancel") process.exit(13)
    reply(pendingBind, { sessionId, configOptions })
  } else if (m.method === "session/prompt") {
    // A catalog probe binds a session without interactive capabilities.
    if (!elicitation?.form || !elicitation.url) process.exit(12)
    pendingPrompt = m.id
    const text = m.params.prompt[0].text
    if (text === "disconnect") process.exit(0)
    if (text === "background-url") {
      end()
      ask("background-url", url)
    } else if (text === "choice") {
      send({
        id: text,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "interaction_1", title: "Which answer?" },
          options: [
            { optionId: "1", name: "Same", kind: "allow_once" },
            { optionId: " 2 ", name: "Same", kind: "reject_once" },
          ],
        },
      })
    } else if (text === "wrong-session") {
      ask(text, { ...url, sessionId: "another-binding" })
    } else ask(text, text === "form" || text === "silent-form" ? form : url)
  } else if (!m.method && m.id === "silent-form") {
    if (m.result?.action !== "decline") process.exit(14)
    end()
  } else if (m.method === "session/cancel") {
    reply(pendingPrompt, { stopReason: "cancelled" })
    pendingPrompt = undefined
  } else if (
    !m.method &&
    m.id !== "background-url" &&
    pendingPrompt !== undefined
  ) {
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(m.result ?? m.error) },
        },
      },
    })
    end()
  }
})
