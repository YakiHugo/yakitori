import type { ProvidersStore } from "../../src/gui/store/providers-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import type { SessionStore } from "../../src/gui/store/session-state.ts"
import type { SidebarStore } from "../../src/gui/store/sidebar-store.ts"
import type { UiOverlayStore } from "../../src/gui/store/ui-overlay-store.ts"

type RendererState = SessionStore &
  UiOverlayStore &
  ProvidersStore &
  SidebarStore

// Integration fixtures can seed multiple independent renderer stores together.
export function setTestRendererState(
  patch:
    | Partial<RendererState>
    | ((state: RendererState) => Partial<RendererState>),
  replace = false,
) {
  const state =
    typeof patch === "function"
      ? patch({
          ...useSessionStore.getState(),
          ...useUiOverlayStore.getState(),
          ...useProvidersStore.getState(),
          ...useSidebarStore.getState(),
        })
      : patch
  const apply = <T extends object>(store: {
    getInitialState(): T
    setState(patch: Partial<T>): void
  }) => {
    const initial = store.getInitialState()
    const values = Object.fromEntries(
      Object.entries(state).filter(([key]) => Object.hasOwn(initial, key)),
    ) as Partial<T>
    if (replace || Object.keys(values).length)
      store.setState({ ...(replace && initial), ...values })
  }
  apply(useProvidersStore)
  apply(useSidebarStore)
  apply(useSessionStore)
  apply(useUiOverlayStore)
}
