// JSON-RPC names shared by the server sender and the GUI matcher.
// Dependency-free so the browser bundle can import it without node builtins.
export const websocketRpcPath = "/rpc"

export const sessionCompletedMethod = "session/completed"
export const goalChangedMethod = "goal/changed"
export const sessionEventMethod = "session/event"
export const sessionTransientMethod = "session/transient"
export const sessionPermissionRequestedMethod = "session/permissionRequested"
export const sessionSubscriptionErrorMethod = "session/subscriptionError"
export const sessionHistoryResetMethod = "session/historyReset"
export const sidebarChangedMethod = "sidebar/changed"
export const sessionsActivityMethod = "sessions/activity"
export const sessionQueueChangedMethod = "session/queue/changed"
export const sessionElicitationChangedMethod = "session/elicitation/changed"
export const projectChangedMethod = "project/changed"
export const mcpStatusChangedMethod = "mcp/statusChanged"
export const computerStatusChangedMethod = "computer/statusChanged"
export const browserOwnerChangedMethod = "browser/ownerChanged"
export const providerConfigurationChangedMethod =
  "provider/configuration/changed"
export const configChangedMethod = "config/changed"
export const clientStateChangedMethod = "clientState/changed"
export const sessionPermissionRequestMethod = "session/permission/request"
