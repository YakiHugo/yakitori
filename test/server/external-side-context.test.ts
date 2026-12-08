import { expect, it } from "vitest"
import { externalSideToolOutput } from "../../src/server/external-side-context.ts"

it("preserves the output and a distinct error from a failed tool", () => {
  expect(
    externalSideToolOutput({
      resultText: "Read the first record",
      resultErrorMessage: "The second record is malformed",
    }),
  ).toBe("Read the first record\nThe second record is malformed")
  expect(
    externalSideToolOutput({
      streamOutput: "Opening the second record\nPermission denied",
      resultErrorMessage: "Permission denied",
    }),
  ).toBe("Opening the second record\nPermission denied")
})
