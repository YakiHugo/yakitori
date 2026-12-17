// Stand in for an ACP child. Use MCP over the advertised transport, including
// calling a hidden tool directly so listing alone cannot mask broken filtering.
import { appendFile } from "node:fs/promises"
import { createInterface } from "node:readline"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

async function connectMcp(entry) {
  const mcp = new Client({ name: "fixture", version: "1" })
  await mcp.connect(
    new StdioClientTransport({
      command: entry.command,
      args: entry.args,
      env: Object.fromEntries(
        entry.env.map(({ name, value }) => [name, value]),
      ),
      stderr: "ignore",
    }),
  )
  return mcp
}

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
let witness
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line)
  try {
    let result = {}
    if (method === "initialize")
      result = {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: "fixture" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, resume: {} },
        },
      }
    if (method === "session/list") result = { sessions: [] }
    if (method === "session/prompt" && witness) {
      const mcp = await connectMcp(witness)
      try {
        const text = params.prompt[0].text
        const { content } = await mcp.callTool(
          text === "ask"
            ? { name: "ask_witness", arguments: {} }
            : { name: "url_witness", arguments: { url: text } },
        )
        // Only the witness server gets the answer. Record protocol outcomes.
        await appendFile(
          process.env.MCP_TEST_TRACE,
          `${JSON.stringify({ action: text === "ask" ? "finished" : content[0].text })}\n`,
        )
        result = { stopReason: "end_turn" }
      } finally {
        await mcp.close()
      }
    }
    if (method === "session/new" && process.argv[2] === "prompt") {
      witness = params.mcpServers[0]
      result = { sessionId: "new-remote-id", configOptions }
    } else if (
      ["session/new", "session/load", "session/resume"].includes(method)
    ) {
      const reports = []
      for (const entry of params.mcpServers) {
        const mcp = await connectMcp(entry)
        try {
          const { tools } = await mcp.listTools()
          const { content } = await mcp.callTool({
            name: "read_witness",
            arguments: {},
          })
          let denied = false
          try {
            await mcp.callTool({ name: "excluded_witness", arguments: {} })
          } catch {
            denied = true
          }
          reports.push({
            name: entry.name,
            tools: tools.map((tool) => tool.name),
            result: content[0]?.text,
            denied,
          })
        } finally {
          await mcp.close()
        }
      }
      await appendFile(
        process.env.MCP_TEST_TRACE,
        JSON.stringify({ method, reports, descriptors: params.mcpServers }) +
          "\n",
      )
      result =
        method === "session/new"
          ? { sessionId: "new-remote-id", configOptions }
          : { configOptions }
    }
    if (id !== undefined)
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`,
      )
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: "Could not use forwarded MCP tool" },
      })}\n`,
    )
  }
}
