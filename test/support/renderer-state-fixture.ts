import type { ProvidersStore } from "../../src/gui/store/providers-store.ts"
import {
  useProvidersStore,
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import type { SessionStore } from "../../src/gui/store/session-state.ts"
import type {
  ProjectSessionList,
  SidebarStore,
} from "../../src/gui/store/sidebar-store.ts"
import type { UiOverlayStore } from "../../src/gui/store/ui-overlay-store.ts"
import type { WorkbenchSession } from "../../src/protocol/workbench.ts"

type RendererState = SessionStore &
  UiOverlayStore &
  ProvidersStore &
  SidebarStore

export function sidebarFixture(
  lists: Record<string, ProjectSessionList>,
): Pick<SidebarStore, "sessionPages" | "sessionsById"> {
  const sessionPages: SidebarStore["sessionPages"] = {}
  const sessionsById = new Map<string, WorkbenchSession>()
  for (const [key, { sessions, ...page }] of Object.entries(lists)) {
    const boundary = page.nextCursor
      ? sessions.findLast((session) => session.id !== page.revealedId)
      : undefined
    sessionPages[key] = {
      ...page,
      ids: sessions.map((session) => session.id),
      ...(boundary && { boundary }),
    }
    for (const session of sessions) sessionsById.set(session.id, session)
  }
  return { sessionPages, sessionsById }
}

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
