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
  return {
    kind: "tool",
    action: requirement.action,
    ...(requirement.subject === undefined
      ? {}
      : { subject: requirement.subject }),
    ...(requirement.reason === undefined ? {} : { reason: requirement.reason }),
  }
}
