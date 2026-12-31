// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { QueuedInputs } from "../../src/gui/components/queued-inputs.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import { textInputDraft } from "../../src/gui/input-draft.ts"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { pastePrompt } from "./prompt-editor-helpers.ts"

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

beforeEach(() => {
  request.mockReset()
  setTestRendererState({
    ...createInitialSessionState(),
    selection: { sessionId: "session_1" },
    queuedItems: [
      {
        id: "input_1",
        sessionId: "session_1",
        input: { submissionId: "request_1", content: textInputDraft("hello") },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  })
})
afterEach(cleanup)

it("canceling one queued row removes it while preserving the other row", async () => {
  const user = userEvent.setup()
  let items = [
    ...useSessionStore.getState().queuedItems,
    {
      id: "input_2",
      sessionId: "session_1",
      input: {
        submissionId: "request_2",
        content: textInputDraft("keep this follow-up"),
      },
      createdAt: "2026-01-01T00:00:01.000Z",
    },
  ]
  useSessionStore.setState({ queuedItems: items })
  request.mockImplementation(
    async (method: string, params: { inputId?: string }) => {
      if (method === "session/input/cancel") {
        items = items.filter((item) => item.id !== params.inputId)
        return { sessionId: "session_1", inputId: params.inputId }
      }
      if (method === "session/queue/list") return { items }
      throw new Error(`Unexpected RPC method: ${method}`)
    },
  )
  render(
    <TooltipProvider>
      <QueuedInputs />
    </TooltipProvider>,
  )
  expect(screen.queryByText("keep this follow-up")).toBeNull()
  const toggle = screen.getByRole("button", { name: "Queued · 2" })
  toggle.focus()
  await user.keyboard("{Enter}")
  expect(screen.getByText("keep this follow-up")).toBeDefined()
  await user.keyboard(" ")
  expect(screen.queryByText("keep this follow-up")).toBeNull()
  await user.click(toggle)
  const row = screen.getByText("keep this follow-up").closest("div")
  if (!row) throw new Error("Expected the queued input row")
  await user.click(
    within(row).getByRole("button", { name: "Cancel queued input" }),
  )

  await waitFor(() =>
    expect(screen.queryByText("keep this follow-up")).toBeNull(),
  )
  expect(screen.getByText("hello")).toBeDefined()
  expect(
    screen.getAllByRole("button", { name: "Cancel queued input" }),
  ).toHaveLength(1)
})

it("retains a queued edit after Enter fails and closes after retry succeeds", async () => {
  const user = userEvent.setup()
  request.mockRejectedValue(new Error("Offline update failed"))
  render(
    <TooltipProvider>
      <QueuedInputs />
    </TooltipProvider>,
  )
  await user.click(screen.getByRole("button", { name: "Edit queued input" }))
  const editor = screen.getByRole("textbox", { name: "Edit queued input" })
  await pastePrompt(editor, " edited")
  fireEvent.keyDown(editor, { key: "Enter" })
  await waitFor(() =>
    expect(useSessionStore.getState().message).toBe("Offline update failed"),
  )
  expect(request.mock.calls[0]?.[0]).toBe("session/queue/update")
  expect(
    screen.getByRole("textbox", { name: "Edit queued input" }).textContent,
  ).toBe("hello edited")
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    false,
  )
  request.mockImplementation(async (method: string) =>
    method === "session/queue/list"
      ? {
          items: useSessionStore.getState().queuedItems.map((item) => ({
            ...item,
            input: { ...item.input, content: textInputDraft("hello edited") },
          })),
        }
      : {},
  )
  await user.click(screen.getByRole("button", { name: "Save" }))
  await waitFor(() =>
    expect(
      screen.queryByRole("textbox", { name: "Edit queued input" }),
    ).toBeNull(),
  )
  expect(screen.getByText("hello edited")).toBeDefined()
})

it("a completed save cannot close a new edit opened after cancellation", async () => {
  const user = userEvent.setup()
  let finish: (() => void) | undefined
  request.mockImplementation(async (method: string) => {
    if (method === "session/queue/update")
      await new Promise<void>((resolve) => {
        finish = resolve
      })
    return method === "session/queue/list"
      ? { items: useSessionStore.getState().queuedItems }
      : {}
  })
  render(
    <TooltipProvider>
      <QueuedInputs />
    </TooltipProvider>,
  )
  await user.click(screen.getByRole("button", { name: "Edit queued input" }))
  await pastePrompt(
    screen.getByRole("textbox", { name: "Edit queued input" }),
    " old",
  )
  await user.click(screen.getByRole("button", { name: "Save" }))
  expect(screen.getByRole("button", { name: "Save" })).toHaveProperty(
    "disabled",
    true,
  )
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  await user.click(screen.getByRole("button", { name: "Edit queued input" }))
  await pastePrompt(
    screen.getByRole("textbox", { name: "Edit queued input" }),
    " new",
  )
  await act(async () => {
    finish?.()
  })
  expect(
    screen.getByRole("textbox", { name: "Edit queued input" }).textContent,
  ).toBe("hello new")
})

it("preserves images when reopening a canceled edit and saving new text", async () => {
  const user = userEvent.setup()
  const image = {
    name: "diagram.png",
    mediaType: "image/png" as const,
    sizeBytes: 9,
    file: { rolloutId: "session_1", path: "attachments/queued/diagram.png" },
  }
  const parts = [
    { type: "text" as const, text: "before" },
    { type: "image" as const, ...image },
    { type: "text" as const, text: "after" },
  ]
  const updateQueuedInput = vi.fn(async () => true)
  const queuedItems = useSessionStore.getState().queuedItems.map((item) => ({
    ...item,
    input: { ...item.input, content: inputFixture(parts) },
  }))
  const originalQueuedItems = structuredClone(queuedItems)
  useSessionStore.setState({ queuedItems, updateQueuedInput })
  render(
    <TooltipProvider>
      <QueuedInputs />
    </TooltipProvider>,
  )

  await user.click(screen.getByRole("button", { name: "Edit queued input" }))
  let editor = screen.getByRole("textbox", { name: "Edit queued input" })
  await pastePrompt(editor, "discarded ")
  await user.click(screen.getByRole("button", { name: "Cancel" }))
  expect(updateQueuedInput).not.toHaveBeenCalled()
  expect(
    screen.queryByRole("textbox", { name: "Edit queued input" }),
  ).toBeNull()

  await user.click(screen.getByRole("button", { name: "Edit queued input" }))
  editor = screen.getByRole("textbox", { name: "Edit queued input" })
  expect(editor.textContent).not.toContain("discarded")
  await pastePrompt(editor, " updated")
  await user.click(screen.getByRole("button", { name: "Save" }))
  expect(updateQueuedInput).toHaveBeenCalledExactlyOnceWith(
    "input_1",
    createUserInput("beforeafter updated", [image]),
  )
  expect(useSessionStore.getState().queuedItems).toEqual(originalQueuedItems)
})
