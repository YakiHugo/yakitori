import { expect, it } from "vitest"
import { selectPrimaryBucket } from "../../src/gui/lib/subscription-usage.ts"

it("does not borrow a more depleted quota from another model family", () => {
  const gemini = { name: "Weekly", group: "Gemini Models", usedPercent: 5 }
  const claude = {
    name: "Weekly",
    group: "Claude and GPT models",
    usedPercent: 90,
  }
  expect(selectPrimaryBucket([claude, gemini], "gemini-4-neon")).toEqual(gemini)
  expect(selectPrimaryBucket([claude], "gemini-4-neon")).toBeUndefined()
})
