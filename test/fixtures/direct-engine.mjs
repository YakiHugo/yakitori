import { createServer } from "node:http"
const prompt = { command: "echo approved" }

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
  const sessionID = "ses_private"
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
        tool: { messageID: info.id },
        permission: "bash",
        metadata: prompt,
      })
      complete = (decision) =>
        reply({ info, parts: [{ ...part, text: `answer ${decision}` }] })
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
