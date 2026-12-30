import { expect, it } from "vitest"
import { presentTool } from "../../src/gui/tool-presentation.ts"

it("shows the failure and the committed part of an incomplete batch", () => {
  expect(
    presentTool({
      kind: "tool",
      turnId: "turn_1",
      toolCallId: "tool_edit_file",
      state: "failed",
      resultError: true,
      resultText: "write_failed: Could not write src/b.ts.",
      execution: {
        itemId: "item_edit_file",
        toolCallId: "tool_edit_file",
        name: "edit_file",
        input: {},
        requiresPermission: false,
        type: "file_change",
        request: { operation: "edit", paths: ["src/a.ts", "src/b.ts"] },
        changes: [{ path: "src/a.ts", kind: "update" }],
        exact: false,
      },
    }),
  ).toMatchObject({
    subject: "src/a.ts",
    meta: ["partial"],
    detail: {
      kind: "file_changes",
      changes: [{ path: "src/a.ts" }],
      errorText: "write_failed: Could not write src/b.ts.",
    },
  })
})
