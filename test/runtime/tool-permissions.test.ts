import { describe, expect, it } from "vitest"
import { resolveToolPermissionRequest } from "../../src/runtime/tool-permissions.ts"

describe("tool permission policy", () => {
  it("never requests approval for tools with no requirement", () => {
    expect(
      resolveToolPermissionRequest({ kind: "none" }, "auto_file_tools"),
    ).toBeUndefined()
  })

  it.each([
    "file_change",
    "network_fetch",
  ] as const)("auto-approves %s under both policies", (action) => {
    for (const policy of ["always_approve", "auto_file_tools"]) {
      expect(
        resolveToolPermissionRequest({ kind: "approval", action }, policy),
      ).toBeUndefined()
    }
  })

  it.each([
    "command_execution",
    "browser_action",
    "browser_file_upload",
    "computer_control",
    "mcp_tool",
  ] as const)("requests approval for %s only under auto_file_tools", (action) => {
    const details = { action, subject: "target", reason: "specific reason" }
    const requirement = { kind: "approval", ...details } as const
    expect(
      resolveToolPermissionRequest(requirement, "always_approve"),
    ).toBeUndefined()
    expect(
      resolveToolPermissionRequest(requirement, "auto_file_tools"),
    ).toEqual({ kind: "tool", ...details })
  })

  it("rejects an unknown persisted approval policy", () => {
    expect(() =>
      resolveToolPermissionRequest({ kind: "none" }, "future_policy"),
    ).toThrow("Unsupported approval policy: future_policy")
    expect(() =>
      resolveToolPermissionRequest(
        { kind: "approval", action: "command_execution" },
        "future_policy",
      ),
    ).toThrow("Unsupported approval policy: future_policy")
  })
})
