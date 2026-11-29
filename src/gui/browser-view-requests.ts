import type {
  WorkspaceBrowserBridge,
  WorkspaceBrowserShowRequest,
} from "../protocol/workspace-browser.ts"
import { useSessionStore, useUiOverlayStore } from "./store/renderer-stores.ts"
import {
  selectWorkspacePresentation,
  useWorkspaceStore,
} from "./store/workspace-store.ts"

export function connectBrowserViewRequests(
  bridge: Pick<
    WorkspaceBrowserBridge,
    "onShowRequest" | "claimShow" | "completeShow" | "onState"
  >,
): () => void {
  let mounted = true
  const handle = async (request: WorkspaceBrowserShowRequest) => {
    const eligible = () => {
      const workspace = useWorkspaceStore.getState()
      const app = useSessionStore.getState()
      const ownerThreadId =
        app.sessionThreadIds[request.ownerSessionId] ?? request.ownerSessionId
      return (
        mounted &&
        useUiOverlayStore.getState().settingsSection === undefined &&
        workspace.sessionId === ownerThreadId &&
        workspace.tabs.some(
          (tab) =>
            tab.id === request.tabId &&
            tab.kind === "browser" &&
            tab.workspaceSessionId === ownerThreadId,
        )
      )
    }
    if (!eligible()) {
      await bridge.completeShow({
        requestId: request.requestId,
        result: "refused",
      })
      return
    }
    let claimed = false
    try {
      claimed = await bridge.claimShow({ requestId: request.requestId })
      if (!claimed) return
      // Session changes and component unmounts can happen during the claim IPC.
      if (!eligible()) {
        await bridge.completeShow({
          requestId: request.requestId,
          result: "refused",
        })
        return
      }
      useWorkspaceStore.getState().activate(request.tabId)
      const presentation = selectWorkspacePresentation(
        useWorkspaceStore.getState(),
      )
      if (!presentation.open || presentation.activeId !== request.tabId)
        throw new Error(
          "The claimed browser tab was not selected in its workspace.",
        )
      await bridge.completeShow({
        requestId: request.requestId,
        result: "applied",
      })
    } catch (cause) {
      if (claimed) {
        try {
          await bridge.completeShow({
            requestId: request.requestId,
            result: "failed",
          })
        } catch (cleanup) {
          throw new AggregateError(
            [cause, cleanup],
            "Browser display and acknowledgement failed.",
          )
        }
      }
      throw cause
    }
  }
  const unsubscribe = bridge.onShowRequest((request) => {
    void handle(request).catch((cause) => {
      queueMicrotask(() => {
        throw cause
      })
    })
  })
  const removeTabListener = bridge.onState((state) => {
    const workspace = useWorkspaceStore.getState()
    if (state.closed) workspace.closeTab(state.tabId)
    else if (state.openerTabId)
      workspace.adoptBrowserPopup(state.tabId, state.openerTabId)
    else if (state.ownerSessionId) {
      const app = useSessionStore.getState()
      workspace.adoptAgentBrowser(
        state.tabId,
        app.sessionThreadIds[state.ownerSessionId] ?? state.ownerSessionId,
      )
    }
  })
  return () => {
    mounted = false
    unsubscribe()
    removeTabListener()
  }
}
