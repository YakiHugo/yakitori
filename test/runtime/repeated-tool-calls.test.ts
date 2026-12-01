import { expect, it } from "vitest"
import { RepeatedToolCalls } from "../../src/runtime/repeated-tool-calls.ts"

it("starts a fresh observation streak when the visible result changes", () => {
  const calls = new RepeatedToolCalls()
  let callId = 0
  function observe(status: string) {
    calls.observe(
      "inspect",
      { target: "current" },
      "observe",
      { ok: true, output: { status }, content: status },
      {
        content: [
          {
            type: "text",
            text: `Full result saved to /assets/call_${++callId}/result.txt`,
          },
        ],
      },
    )
    return calls.beforeSampling()
  }
  for (let index = 0; index < 11; index++) observe("queued")
  expect(observe("working")).toBeUndefined()
  expect(observe("working")).toBeUndefined()
  expect(observe("working")).toContain("3 consecutive times")
  for (let index = 0; index < 8; index++) observe("working")
  expect(() => observe("working")).toThrow("12 consecutive calls")
})
