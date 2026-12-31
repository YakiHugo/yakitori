import { expect, it } from "vitest"
import { parseMcpSetup } from "../../src/gui/components/mcp-setup.ts"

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
