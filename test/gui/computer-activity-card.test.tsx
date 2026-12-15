// @vitest-environment happy-dom

import { cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { buildComputerAppContext } from "../../src/gui/computer-activity.ts"
import { ToolCell } from "../../src/gui/components/cells/tool-cell.tsx"
import { ComputerActivityCard } from "../../src/gui/components/computer-activity-card.tsx"
import { ComputerActivityContext } from "../../src/gui/components/computer-activity-context.ts"
import { ConversationMessages } from "../../src/gui/components/conversation-messages.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import {
  createExecutionViewState,
  type ExecutionEntry,
  projectExecutionView,
} from "../../src/gui/execution-view.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import type { JsonValue } from "../../src/protocol/json.ts"
import { inputParts } from "./input-fixtures.ts"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="

function computerEntry(
  id: string,
  tool: string,
  args: JsonValue,
  options?: {
    readonly state?: ToolEntry["state"]
    readonly resultText?: string
    readonly resultError?: boolean
    readonly withScreenshot?: boolean
  },
): ToolEntry {
  return {
    kind: "tool",
    toolCallId: `tool_${id}`,
    turnId: "turn_cua",
    state: options?.state ?? "completed",
    ...(options?.resultText === undefined
      ? {}
      : { resultText: options.resultText }),
    ...(options?.resultError === undefined
      ? {}
      : { resultError: options.resultError }),
    ...(options?.withScreenshot
      ? {
          resultContent: [
            {
              type: "image",
              mediaType: "image/png",
              data: PNG_1X1,
            },
          ],
        }
      : {}),
    execution: {
      itemId: `item_${id}`,
      toolCallId: `tool_${id}`,
      name: `computer__${tool}`,
      input: args,
      requiresPermission: false,
      type: "mcp_tool_call",
      server: "computer",
      tool,
      arguments: args,
    },
  }
}

describe("ComputerActivityCard", () => {
  beforeEach(() => {
    useWorkspaceStore.setState({
      tabs: [],
      sessionId: undefined,
      presentationBySession: {
        "": { open: false, expanded: false, activeId: undefined },
      },
    })
  })

  afterEach(() => {
    cleanup()
  })

  it("renders a live preview card while active and morphs into a thumbnail summary strip when completed", async () => {
    const user = userEvent.setup()
    const listed = computerEntry(
      "list",
      "observe",
      { action: "list" },
      {
        resultText: JSON.stringify({
          apps: [{ pid: 77, name: "Notes" }],
          windows: [{ pid: 77, window_id: 9 }],
        }),
      },
    )
    const observed = computerEntry(
      "observe",
      "observe",
      { action: "observe", window_id: 9 },
      {
        resultText: "snapshot_id: snap_1\npid: 77\nwindow_id: 9\n<ax-tree>",
        withScreenshot: true,
      },
    )
    const activeClick = computerEntry(
      "click",
      "input",
      { action: "click", snapshot_id: "snap_1", element: 2 },
      { state: "requested" },
    )
    const activeEntries: readonly [ToolEntry, ...ToolEntry[]] = [
      listed,
      observed,
      activeClick,
    ]
    const context = buildComputerAppContext(activeEntries)

    const { container, rerender } = render(
      <ComputerActivityContext.Provider value={context}>
        <ComputerActivityCard entries={activeEntries} apiBase="http://127.0.0.1">
          {activeEntries.map((entry) => (
            <ToolCell key={entry.toolCallId} entry={entry} />
          ))}
        </ComputerActivityCard>
      </ComputerActivityContext.Provider>,
    )

    const card = container.querySelector(".computer-card")
    expect(card?.getAttribute("data-variant")).toBe("preview")
    expect(card?.getAttribute("data-status")).toBe("active")
    expect(screen.getByText("Clicking in Notes")).toBeDefined()
    expect(screen.getByText("Using computer")).toBeDefined()
    expect(container.querySelector(".computer-card-preview-image")).toBeTruthy()
    expect(container.querySelector(".computer-card-thumb")).toBeNull()

    const completedEntries: readonly [ToolEntry, ...ToolEntry[]] = [
      listed,
      observed,
      { ...activeClick, state: "completed" },
    ]
    rerender(
      <ComputerActivityContext.Provider value={context}>
        <ComputerActivityCard
          entries={completedEntries}
          apiBase="http://127.0.0.1"
        >
          {completedEntries.map((entry) => (
            <ToolCell key={entry.toolCallId} entry={entry} />
          ))}
        </ComputerActivityCard>
      </ComputerActivityContext.Provider>,
    )

    expect(card?.getAttribute("data-variant")).toBe("summary")
    expect(card?.getAttribute("data-status")).toBe("completed")
    expect(screen.getByText("Used Notes")).toBeDefined()
    expect(screen.getByText("Computer · 3 actions")).toBeDefined()
    expect(container.querySelector(".computer-card-thumb")).toBeTruthy()
    expect(container.querySelector(".computer-card-preview-image")).toBeNull()

    // Steps remain collapsed until the card trigger is clicked.
    expect(screen.queryByText("Listed Mac apps")).toBeNull()
    await user.click(screen.getByRole("button", { name: /Used Notes/ }))
    expect(screen.getByText("Listed Mac apps")).toBeDefined()
    expect(screen.getByText("Looked at Notes")).toBeDefined()
    expect(screen.getByText("Clicked in Notes")).toBeDefined()
  })

  it("shows the side-panel placeholder when the right-side computer panel is active and opens it from the action button", async () => {
    const user = userEvent.setup()
    const entry = computerEntry(
      "observe_live",
      "observe",
      { action: "observe" },
      { state: "requested", withScreenshot: true },
    )

    const { container } = render(
      <ComputerActivityCard entries={[entry]} apiBase="http://127.0.0.1">
        <ToolCell entry={entry} />
      </ComputerActivityCard>,
    )

    expect(container.querySelector(".computer-card-preview-image")).toBeTruthy()
    await user.click(
      screen.getByRole("button", { name: "Open computer panel" }),
    )

    const state = useWorkspaceStore.getState()
    const presentation = state.presentationBySession[""]
    expect(presentation?.open).toBe(true)
    expect(
      state.tabs.find((tab) => tab.id === presentation?.activeId)?.kind,
    ).toBe("computer")

    expect(
      screen.getByText("Computer live view is open in the side panel"),
    ).toBeDefined()
    expect(container.querySelector(".computer-card-preview-image")).toBeNull()
  })

  it("surfaces failed status on the summary card", () => {
    const failedEntry = computerEntry(
      "failed_click",
      "input",
      { action: "click" },
      { state: "failed", resultError: true },
    )

    const { container } = render(
      <ComputerActivityCard entries={[failedEntry]} apiBase="http://127.0.0.1">
        <ToolCell entry={failedEntry} />
      </ComputerActivityCard>,
    )

    const card = container.querySelector(".computer-card")
    expect(card?.getAttribute("data-status")).toBe("failed")
    expect(screen.getByText("Failed")).toBeDefined()
  })

  it("renders ComputerActivityCard inside ConversationMessages without duplicating screenshots as tool attachments", () => {
    const listed = computerEntry(
      "list_tx",
      "observe",
      { action: "list" },
      {
        resultText: JSON.stringify({
          apps: [{ pid: 77, name: "Notes" }],
          windows: [{ pid: 77, window_id: 9 }],
        }),
      },
    )
    const observed = computerEntry(
      "observe_tx",
      "observe",
      { action: "observe", window_id: 9 },
      {
        resultText: "snapshot_id: snap_tx\npid: 77\nwindow_id: 9\n<ax-tree>",
        withScreenshot: true,
      },
    )
    const activeClick = computerEntry(
      "click_tx",
      "input",
      { action: "click", snapshot_id: "snap_tx", element: 1 },
      { state: "requested" },
    )

    const entries: readonly ExecutionEntry[] = [
      {
        kind: "user_input",
        inputId: "input_cua",
        text: "Check Notes",
        at: "2026-12-15T00:00:00Z",
        content: inputParts("Check Notes"),
      },
      listed,
      observed,
      activeClick,
    ]

    const { container } = render(
      <TooltipProvider>
        <ConversationMessages
          view={projectExecutionView({
            ...createExecutionViewState(),
            entries,
            activeTurnId: "turn_cua",
          })}
        />
      </TooltipProvider>,
    )

    expect(container.querySelector(".computer-card")).toBeTruthy()
    expect(screen.getByText("Clicking in Notes")).toBeDefined()
    expect(screen.queryByLabelText("Tool attachments")).toBeNull()
    expect(container.querySelectorAll("img")).toHaveLength(1)
  })
})
