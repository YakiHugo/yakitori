// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { QueuedInputs } from "../../src/gui/components/queued-inputs.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createUserInput } from "../../src/protocol/user-input.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { inputParts } from "./input-fixtures.ts"
import { pastePrompt } from "./prompt-editor-helpers.ts"

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
})

afterEach(() => {
  cleanup()
})

describe("queued inputs", () => {
  it("renders nothing while no input is queued", () => {
    useSessionStore.setState({ queuedItems: [] })
    const { container } = render(
      <TooltipProvider>
        <QueuedInputs />
      </TooltipProvider>,
    )

    expect(container.firstChild).toBeNull()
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
    const queuedItems = seedQueuedInput().map((item) => ({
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

  it("disables the cancel button while the cancel is in flight", () => {
    useSessionStore.setState({
      queuedItems: seedQueuedInput(),
      inFlightActions: new Set(["cancel-input:input_1"]),
    })
    render(
      <TooltipProvider>
        <QueuedInputs />
      </TooltipProvider>,
    )

    expect(
      screen.getByRole("button", { name: "Cancel queued input" }),
    ).toHaveProperty("disabled", true)
  })

  it("shows reorder controls only for movable directions while an expanded multi-item queue is open", async () => {
    const user = userEvent.setup()
    const reorderQueuedInputs = vi.fn(async () => {})
    useSessionStore.setState({
      queuedItems: [
        ...seedQueuedInput(),
        {
          id: "input_2",
          sessionId: "session_1",
          input: {
            submissionId: "request_2",
            content: inputFixture(inputParts("second")),
          },
          createdAt: "2026-01-01T00:00:01.000Z",
        },
      ],
      reorderQueuedInputs,
    })
    render(
      <TooltipProvider>
        <QueuedInputs embedded />
      </TooltipProvider>,
    )

    expect(
      screen.queryByRole("button", { name: "Move queued input up" }),
    ).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Move queued input down" }),
    ).toBeNull()

    await user.click(
      screen.getByRole("button", { name: "1 more message queued" }),
    )
    expect(
      screen.getAllByRole("button", { name: "Move queued input up" }),
    ).toHaveLength(1)
    expect(
      screen.getAllByRole("button", { name: "Move queued input down" }),
    ).toHaveLength(1)

    await user.click(
      screen.getByRole("button", { name: "Move queued input down" }),
    )
    expect(reorderQueuedInputs).toHaveBeenCalledExactlyOnceWith([
      "input_2",
      "input_1",
    ])
  })
})

function seedQueuedInput() {
  return [
    {
      id: "input_1",
      sessionId: "session_1",
      input: {
        submissionId: "request_1",
        content: inputFixture(inputParts("hello")),
      },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ]
}
