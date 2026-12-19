import { expect, it } from "vitest"
import { parseMcpSetup } from "../../src/gui/components/mcp-setup.ts"

it.each([
  ["mcp.notion.com/mcp", "notion", "https://mcp.notion.com/mcp"],
  [
    " http://localhost:3333/mcp ",
    "localhost-3333",
    "http://localhost:3333/mcp",
  ],
  ["127.0.0.1:8081", "localhost-8081", "http://127.0.0.1:8081"],
  [
    "https://docs.example.org/mcp?key=demo",
    "docs",
    "https://docs.example.org/mcp?key=demo",
  ],
])("suggests a name from the host of %s", (input, name, url) => {
  expect(parseMcpSetup(input)).toEqual({ name, entry: { url } })
})

it("preserves quoted command paths, empty arguments, and escaped spaces", () => {
  expect(
    parseMcpSetup(`'/tmp/My Tools/uvx' mcp-server-time --city=New\\ York ""`),
  ).toEqual({
    name: "time",
    entry: {
      command: "/tmp/My Tools/uvx",
      args: ["mcp-server-time", "--city=New York", ""],
    },
  })
})

it.each([
  "https://user:password@docs.example.org",
  "file:///tmp/example",
  "https://",
  "npx 'unclosed",
  "node one.js\nnode two.js",
  "npx demo && echo unexpected",
])("rejects invalid addresses and ambiguous commands (%s)", (input) => {
  expect(parseMcpSetup(input)).toHaveProperty("error")
})
