// @vitest-environment happy-dom
import { act, cleanup, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, expect, it } from "vitest"
import { useNavigationHistory } from "../../src/gui/hooks/use-navigation-history.ts"
import {
  chooseNewEngine,
  initialEngineState,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

beforeEach(() => {
  localStorage.clear()
  useEngineStore.setState(initialEngineState, true)
})
afterEach(cleanup)

it("replaces a draft when it receives a server ID rather than adding a second visit", async () => {
  const { result } = renderHook(useNavigationHistory)
  await act(async () => useUiOverlayStore.getState().openSettings("general"))
  await act(async () =>
    useSessionStore
      .getState()
      .clearSessionSelection({ projectId: "project-a" }),
  )
  await act(async () =>
    useSessionStore.setState({ selection: { sessionId: "created-session" } }),
  )
  await act(async () => result.current.back())
  expect(useUiOverlayStore.getState().settingsSection).toBe("general")
  expect(useSessionStore.getState().selection.sessionId).toBeUndefined()
})

it("coalesces cross-store engine selection and restores the engine draft", async () => {
  setTestRendererState({
    currentProject: "project-a",
    sessionSelectionIntentRevision: 1,
  })
  const { result } = renderHook(useNavigationHistory)
  await act(async () => chooseNewEngine("acp"))
  await act(async () => result.current.back())
  expect(useEngineStore.getState().engineId).toBeUndefined()
  expect(result.current.canGoBack).toBe(false)
  await act(async () => result.current.forward())
  expect(useEngineStore.getState().engineId).toBe("acp")
  expect(useSidebarStore.getState().currentProject).toBe("project-a")
  expect(result.current.canGoForward).toBe(false)
})

it("drops destinations belonging to a previous API server", async () => {
  const { result } = renderHook(useNavigationHistory)
  await act(async () => useUiOverlayStore.getState().openSettings("general"))
  expect(result.current.canGoBack).toBe(true)
  await act(async () =>
    useSessionStore.setState({ apiBase: "http://127.0.0.1:5999" }),
  )
  expect(result.current.canGoBack).toBe(false)
  expect(result.current.canGoForward).toBe(false)
})
