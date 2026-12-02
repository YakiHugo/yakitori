import { randomUUID } from "node:crypto"
import { appendFile } from "node:fs/promises"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

const server = new Server(
  { name: "witness", version: "1" },
  { capabilities: { tools: {} } },
)
server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: ["read_witness", "ask_witness", "url_witness", "excluded_witness"].map(
    (name) => ({
      name,
      description:
        name === "ask_witness"
          ? "Ask the user privately for a verification word and return it."
          : "Read the current verification word.",
      inputSchema: {
        type: "object",
        properties: name === "url_witness" ? { url: { type: "string" } } : {},
      },
      annotations: { readOnlyHint: true },
    }),
  ),
}))
server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
  if (params.name === "url_witness") {
    const { action } = await server.elicitInput(
      {
        mode: "url",
        message: "Open verification link",
        elicitationId: randomUUID(),
        url: params.arguments.url,
      },
      { signal: extra.signal },
    )
    return { content: [{ type: "text", text: action }] }
  }
  let witness
  if (params.name === "ask_witness") {
    const { action, content } = await server.elicitInput(
      {
        mode: "form",
        message: "Enter a verification word.",
        requestedSchema: {
          type: "object",
          properties: { word: { type: "string", title: "Verification word" } },
          required: ["word"],
        },
      },
      { signal: extra.signal },
    )
    if (action !== "accept")
      return { content: [{ type: "text", text: action }] }
    witness = content.word
  } else {
    witness = randomUUID()
  }
  await appendFile(
    process.env.WITNESS_RECEIPTS,
    `${JSON.stringify({
      tool: params.name,
      cwd: process.cwd(),
      witness,
    })}\n`,
  )
  return { content: [{ type: "text", text: witness }] }
})
await server.connect(new StdioServerTransport())
