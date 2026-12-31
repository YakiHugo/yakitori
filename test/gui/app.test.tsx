// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useNoticeStore } from "../../src/gui/store/notice-store.ts"
import { App } from "../../src/gui/app.tsx"
import { createExecutionViewState } from "../../src/shared/execution-view.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type { ApiSessionDetail } from "../../src/server/protocol.ts"
import { inputParts } from "./input-fixtures.ts"

const sessionId = "session_1"

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
  useNoticeStore.getState().reset()
})

afterEach(() => {
  cleanup()
})

describe("app shell", () => {
  it("interrupts the main turn with Escape without changing its draft, and does nothing when idle", async () => {
    const cancelTurn = vi.fn(async (_turnId: string) => {})
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail(),
      execution: { ...createExecutionViewState(), activeTurnId: "turn_esc" },
      promptDraft: inputParts("keep this draft"),
      cancelTurn,
    })
    render(<App />)
    const editor = screen.getByRole("textbox", { name: "Message the Mate" })
    await act(async () =>
      fireEvent.keyDown(editor, { key: "Escape", keyCode: 27 }),
    )
    await waitFor(() =>
      expect(cancelTurn).toHaveBeenCalledExactlyOnceWith("turn_esc"),
    )
    expect(editor.textContent).toBe("keep this draft")
    act(() =>
      useSessionStore.setState({ execution: createExecutionViewState() }),
    )
    await act(async () =>
      fireEvent.keyDown(editor, { key: "Escape", keyCode: 27 }),
    )
    expect(cancelTurn).toHaveBeenCalledOnce()
  })

  it("keeps archived session actions unavailable until replay completes", () => {
    useSessionStore.setState({
      selection: { sessionId },
      selectedSession: sessionDetail({ archived: true }),
      hydratingSessionId: sessionId,
    })
    render(<App />)
    expect(
      screen.queryByRole("button", { name: "Restore conversation" }),
    ).toBeNull()
    act(() => useSessionStore.setState({ hydratingSessionId: undefined }))
    expect(
      screen.getByRole("button", { name: "Restore conversation" }),
    ).toBeDefined()
  })
})

function sessionDetail(
  overrides: Partial<ApiSessionDetail> = {},
): ApiSessionDetail {
  return {
    id: sessionId,
    rolloutId: `rollout_${sessionId}`,
    conversationId: "conversation_1",
    projectId: "project_1",
    title: "Session",
    createdAt: "2026-09-12T00:00:00Z",
    updatedAt: "2026-09-12T00:00:00Z",
    seq: 1,
    pendingInputs: [],
    pendingPermissions: [],
    counts: {
      turns: 1,
      inputs: 1,
      tools: 0,
      pendingInputs: 0,
      items: 0,
      permissions: 0,
    },
    ...overrides,
  }
}
