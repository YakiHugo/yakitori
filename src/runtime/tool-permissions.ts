import type { NonInteractiveApprovalMode } from "../protocol/input-queue.ts"
import type {
  ToolApprovalRequirement,
  ToolPermissionRequest,
} from "./tools/types.ts"

export function resolveToolPermissionRequest(
  requirement: ToolApprovalRequirement,
  policy: string,
): ToolPermissionRequest | undefined {
  if (policy !== "always_approve" && policy !== "auto_file_tools") {
    throw new Error(`Unsupported approval policy: ${policy}`)
  }
  if (requirement.kind === "none" || policy === "always_approve") {
    return undefined
  }
  if (
    requirement.action === "file_change" ||
    requirement.action === "network_fetch"
  ) {
    return undefined
  }
  return { ...requirement, kind: "tool" }
}

export type NonInteractivePermissionDecision =
  | Readonly<{ decision: "allow" }>
  | Readonly<{ decision: "deny"; reason: string }>

// Evaluates tool approval requirements for non-interactive CLI executions
// directly on the server before entering PermissionGate. Covers all
// ToolApprovalAction categories explicitly so unattended runs never hang
// waiting for a GUI click and never expand beyond allowed local actions.
export function evaluateNonInteractiveToolPermission(
  requirement: ToolApprovalRequirement,
  mode: NonInteractiveApprovalMode,
): NonInteractivePermissionDecision {
  if (requirement.kind === "none") {
    return { decision: "allow" }
  }
  if (mode === "noninteractive-deny") {
    return {
      decision: "deny",
      reason: `Non-interactive deny mode rejected tool action "${requirement.action}". Continue without this action.`,
    }
  }
  // noninteractive-auto permits local coding actions (file edits, network
  // fetches, shell commands subject to catastrophic guards and hooks), while
  // still hard-denying physical desktop control, browser mutations/uploads,
  // provider credential changes, Mate memory mutations (memory_change), and
  // non-read-only external MCP tools.
  if (
    requirement.action === "file_change" ||
    requirement.action === "network_fetch" ||
    requirement.action === "command_execution"
  ) {
    return { decision: "allow" }
  }
  return {
    decision: "deny",
    reason: `Non-interactive auto mode does not permit "${requirement.action}". Continue without this action.`,
  }
}
