import { expect, it } from "vitest"
import { isPortableChatOnlyNative } from "../../src/runtime/models/chat-only-native.ts"
import type { ModelNativeItem } from "../../src/runtime/models/model.ts"

const answer = "A chart of monthly revenue."
const content = [{ type: "text" as const, text: "A chart of monthly revenue." }]
const native: ModelNativeItem = {
  provider: "account",
  model: "vision",
  scope: "owner",
  wireApi: "openai_chat_completions",
  value: { role: "assistant", content: answer },
}

it.each([
  { role: "assistant", content: "different text" },
  { role: "system", content: answer },
  { role: "assistant", content: answer, tool_calls: [] },
  { role: "assistant", content: answer, function_call: {} },
  { role: "assistant", content: answer, reasoning_content: "opaque" },
  { role: "assistant", content: answer, annotations: [] },
  { role: "assistant", content: [{ type: "text", text: answer }] },
  { role: "assistant", content: null },
])("rejects non-equivalent or extended native state: %j", (value) => {
  expect(isPortableChatOnlyNative(content, [{ ...native, value }])).toBe(false)
})

it("rejects other protocols, multiple envelopes and non-text portable blocks", () => {
  expect(
    isPortableChatOnlyNative(content, [
      { ...native, wireApi: "openai_responses" },
    ]),
  ).toBe(false)
  expect(isPortableChatOnlyNative(content, [native, native])).toBe(false)
  expect(
    isPortableChatOnlyNative(
      [{ type: "tool_call", id: "call", name: "mutate", input: {} }],
      [native],
    ),
  ).toBe(false)
})

it("does not admit inherited text beside an own native tool payload", () => {
  const value = { role: "assistant", tool_calls: [{ id: "hidden" }] }
  Object.setPrototypeOf(value, { content: answer })
  expect(isPortableChatOnlyNative(content, [{ ...native, value }])).toBe(false)
})
