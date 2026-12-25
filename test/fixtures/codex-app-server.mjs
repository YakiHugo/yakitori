import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline"

const source = "private-source"
function turn(id, text, reply) {
  return {
    id,
    status: "completed",
    itemsView: "full",
    items: [
      { type: "userMessage", content: [{ type: "text", text }] },
      { type: "agentMessage", id: "message", text: reply },
    ],
  }
}
const history = [
  turn("private-1", "first", "one"),
  turn("private-2", "second", "two"),
]
const threads = new Map([[source, history]])
let active
function send(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`)
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, jsonrpc } = JSON.parse(line)
  if (jsonrpc !== undefined) throw new Error("Unexpected ACP frame")
  const reply = (result) => send({ id, result })
  switch (method) {
    case "initialize":
      reply({ userAgent: "yakitori/0.163.0", codexHome: process.cwd() })
      break
    case "initialized":
    case "thread/unsubscribe":
      if (id) reply({})
      break
    case "model/list":
      reply({ data: [{ model: "fixture", isDefault: true }] })
      break
    case "thread/list":
      reply({ data: [{ id: source, cwd: process.cwd(), name: "Original" }] })
      break
    case "thread/turns/list": {
      const turns = threads.get(params.threadId)
      const offset = Number(params.cursor ?? 0)
      reply({
        data: turns.slice(offset, offset + 1),
        nextCursor: offset + 1 < turns.length ? String(offset + 1) : null,
      })
      break
    }
    case "thread/start":
    case "thread/resume":
    case "thread/fork": {
      if (process.env.TEST_COMPUTER_RELAY && params.config) {
        writeFileSync(
          process.env.TEST_COMPUTER_RELAY,
          JSON.stringify({
            command: params.config["mcp_servers.yakitori_computer.command"],
            args: params.config["mcp_servers.yakitori_computer.args"],
            env: params.config["mcp_servers.yakitori_computer.env"],
          }),
        )
      }
      const fork = method === "thread/fork"
      const threadId = fork
        ? `private-child-${id}`
        : (params.threadId ?? "private-new")
      if (fork) {
        const prefix = history.slice(
          0,
          history.findIndex((row) => row.id === params.lastTurnId) + 1,
        )
        threads.set(threadId, existsSync("ignore-cutoff") ? history : prefix)
      }
      reply({
        thread: {
          id: threadId,
          cwd: process.cwd(),
          forkedFromId: fork ? params.threadId : null,
        },
        model: "fixture",
      })
      break
    }
    case "turn/start": {
      const text = params.input[0].text
      appendFileSync("dispatches", `${text}\n`)
      active = {
        threadId: params.threadId,
        turnId: `private-turn-${id}`,
        itemId: "command",
      }
      reply({ turn: { id: active.turnId } })
      if (text === "disconnect") {
        process.stdout.end(() => process.exit(0))
        break
      }
      send({
        method: "item/started",
        params: {
          ...active,
          item: {
            id: active.itemId,
            type: "commandExecution",
            command: "echo fixture",
          },
        },
      })
      send({
        method: "item/commandExecution/requestApproval",
        id: "approve",
        params: { ...active, command: "echo fixture", cwd: process.cwd() },
      })
      break
    }
    case "turn/interrupt":
      if (
        params.turnId !== active.turnId ||
        params.threadId !== active.threadId
      )
        throw new Error("Wrong turn interrupted")
      reply({})
      send({
        method: "turn/completed",
        params: {
          threadId: active.threadId,
          turn: { id: active.turnId, status: "interrupted" },
        },
      })
      active = undefined
      break
    case undefined: {
      if (!active || id !== "approve") break
      const text = `decision ${result.decision}`
      send({
        method: "item/completed",
        params: {
          ...active,
          item: {
            id: active.itemId,
            type: "commandExecution",
            command: "echo fixture",
            status: "completed",
          },
        },
      })
      send({
        method: "item/completed",
        params: {
          ...active,
          item: {
            type: "fileChange",
            id: "change",
            status: "completed",
            changes: [
              {
                path: "src/main.ts",
                kind: { type: "update" },
                diff: "@@ -1 +1 @@\n-old\n+new\n",
              },
              { path: "new.ts", kind: { type: "add" }, diff: "new file\n" },
            ],
          },
        },
      })
      send({
        method: "item/agentMessage/delta",
        params: { ...active, itemId: "message", delta: text },
      })
      send({
        method: "item/completed",
        params: {
          ...active,
          item: { type: "agentMessage", id: "message", text },
        },
      })
      send({
        method: "turn/completed",
        params: {
          threadId: active.threadId,
          turn: { id: active.turnId, status: "completed" },
        },
      })
      break
    }
    default:
      throw new Error(`Unexpected method ${method}`)
  }
}
