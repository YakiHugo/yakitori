import { useMemo } from "react"
import { type ExecutionView, projectExecutionView } from "../../shared/execution-view.ts"
import { createProvidersStore } from "./providers-store.ts"
import { createSessionStores } from "./session-store.ts"
import { createUiOverlayStore } from "./ui-overlay-store.ts"
export const useProvidersStore = createProvidersStore(
  (): string => useSessionStore.getState().apiBase,
)
export const useUiOverlayStore = createUiOverlayStore({
  selectedSessionId: (): string | undefined =>
    useSessionStore.getState().selection.sessionId,
  opened(section) {
    const state = useProvidersStore.getState()
    if (section === "subscriptions" && !state.subscriptionsFresh())
      void state.loadSubscriptions()
    if (section === "usage") void state.loadUsage()
  },
})
export const { session: useSessionStore, sidebar: useSidebarStore } =
  createSessionStores(useProvidersStore, useUiOverlayStore)
export function useExecutionView(): ExecutionView {
  const execution = useSessionStore((state) => state.execution)
  return useMemo(() => projectExecutionView(execution), [execution])
}
