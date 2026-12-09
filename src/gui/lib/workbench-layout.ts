export const workbenchRailWidth = 48
export const mainConversationMinWidth = 480
export const sidebarMinWidth = 240
export const workspaceMinWidth = 320

export const sidebarDockMinWidth = mainConversationMinWidth + sidebarMinWidth
export const workspaceDockMinWidth = mainConversationMinWidth + workspaceMinWidth
export const threePaneDockMinWidth = workspaceDockMinWidth + sidebarMinWidth

export function sidebarIsDrawer(availableWidth: number, workspaceSplit: boolean) {
  return availableWidth < (workspaceSplit ? threePaneDockMinWidth : sidebarDockMinWidth)
}
