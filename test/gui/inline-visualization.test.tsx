import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ConversationMessages } from "../../src/gui/components/conversation-messages.tsx"
import { ConversationScopeContext } from "../../src/gui/components/conversation-scope.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import {
  createExecutionViewState,
  projectExecutionView,
  reduceExecutionView,
  type ExecutionView,
} from "../../src/gui/execution-view.ts"
import { getAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import {
  emptyVisualizationState,
  type VisualizationDocument,
  type VisualizationBridge,
  type VisualizationEvent,
} from "../../src/protocol/visualization.ts"

const at = "2026-12-12T07:00:00.000Z"
const apiBase = "http://127.0.0.1:9123"
const ref = {
  id: "viz_aee0cb14-e58a-4a0b-87aa-bce95fde3c54",
  title: "Layout",
  itemId: "tool",
  version: 1,
} as const
const outcome = {
  status: "completed",
  answerItemIds: ["a", "b"],
  visualizations: [ref],
} as const
const link = `[Example](yakitori-viz:${ref.id})`
const answer = {
  kind: "assistant",
  turnId: "t",
  at,
  status: "completed",
} as const

function transcript({
  sessionId = "main",
  engineId,
  text = `Before\n\n${link}\n\nAfter`,
  timing = { completedAt: at, outcome },
}: {
  sessionId?: string
  engineId?: string
  text?: string
  timing?: ExecutionView["turnTimings"][string]
} = {}) {
  return (
    <TooltipProvider>
      <ConversationScopeContext.Provider
        value={{
          threadId: sessionId,
          sessionId,
          rolloutId: `${sessionId}-rollout`,
          engineId,
          apiBase,
          workspaceRoot: undefined,
          capabilities: {
            editable: false,
            supportsContextExcerpts: true,
            historyOwnership: engineId ? "observed" : "canonical",
          },
          interactiveQuestions: false,
        }}
      >
        <div data-conversation-pane="">
          <div className="conversation-transcript-viewport">
            <ConversationMessages
              view={{
                ...projectExecutionView(createExecutionViewState()),
                entries: [
                  { ...answer, itemId: "a", text: text.slice(0, 20) },
                  { ...answer, itemId: "b", text: text.slice(20) },
                ],
                turnTimings: { t: timing },
              }}
            />
          </div>
        </div>
      </ConversationScopeContext.Provider>
    </TooltipProvider>
  )
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("only a committed native answer claims an anchor, across split assistant messages", () => {
  const view = render(transcript({ engineId: "external" }))
  expect(screen.queryByRole("region", { name: "Layout" })).toBeNull()
  const pending = reduceExecutionView(createExecutionViewState(), {
    type: "transient",
    event: {
      type: "turn.finished",
      sessionId: "main",
      turnId: "t",
      createdAt: at,
      outcome,
    },
  })
  const timing = projectExecutionView(pending).turnTimings.t
  if (!timing) throw new Error("Missing transient outcome")
  view.rerender(transcript({ timing }))
  expect(screen.queryByRole("region", { name: "Layout" })).toBeNull()
  view.rerender(
    transcript({
      timing: { completedAt: at, outcome: { ...outcome, reason: "truncated" } },
    }),
  )
  expect(screen.queryByRole("region", { name: "Layout" })).toBeNull()
  view.rerender(transcript())
  expect(view.container.textContent).toMatch(/Before.*Layout.*After/su)
  expect(screen.getByRole("region", { name: "Layout" })).toBeTruthy()
})

it("does not move a missing visualization into a quote, inline link or code sample", () => {
  const text = `First paragraph.\n\n> ${link}\n\nInline ${link} here.\n\n\`${link}\``
  const view = render(transcript({ text }))
  expect(view.container.textContent).toMatch(
    /Layout.*First paragraph\..*Example.*Inline Example here\./su,
  )
  expect(screen.getByText(link)).toBeTruthy()
  expect(view.container.querySelector('a[href^="yakitori-viz:"]')).toBeNull()
})

it("copies literal titles in reading order and keeps unrelated Markdown intact", async () => {
  const writeClipboardText = vi.fn(async () => {})
  vi.stubGlobal("yakitoriDesktop", { writeClipboardText })
  const second = {
    ...ref,
    id: "viz_a5692878-3f2e-4c62-983d-b2b2e2b14349",
    title: "Other [A] (USD) + B",
    itemId: "tool_2",
  }
  render(
    transcript({
      timing: {
        completedAt: at,
        outcome: { ...outcome, visualizations: [ref, second] },
      },
      text: `**Before**\n\n${link}\n\nAfter [missing](yakitori-viz:unknown).`,
    }),
  )
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /copy response/i }))
  })
  expect(writeClipboardText).toHaveBeenCalledWith(
    "Other [A] (USD) + B\n\n**Before**\n\nLayout\n\nAfter missing.",
  )
})

it("loads by pane only on visibility and ignores old reads and events after switching, stopping and retrying", async () => {
  const request = vi.spyOn(getAppRpcClient(apiBase), "request")
  const pending = Promise.withResolvers<VisualizationDocument>()
  request.mockReturnValueOnce(pending.promise).mockResolvedValue({
    html: "<button>Side</button>",
    state: emptyVisualizationState,
  })
  const mount = vi
    .fn<VisualizationBridge["mount"]>()
    .mockImplementation(async (id) => ({ partition: id, src: "about:blank" }))
  const close = vi.fn()
  const listeners = new Set<(event: VisualizationEvent) => void>()
  const bridge: VisualizationBridge = {
    mount,
    restore: vi.fn(),
    close,
    update: vi.fn(),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  vi.stubGlobal("yakitoriDesktop", { visualization: bridge })
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600)
  let intersect: (visible: boolean) => void
  let nearby: (visible: boolean) => void
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(
        callback: (entries: Partial<IntersectionObserverEntry>[]) => void,
        options?: IntersectionObserverInit,
      ) {
        const report = (isIntersecting: boolean) =>
          callback([{ isIntersecting }])
        if (Number.parseFloat(options?.rootMargin ?? "0") > 0) nearby = report
        else intersect = report
      }
      observe() {}
      disconnect() {}
    },
  )
  const view = render(transcript())
  expect(request).not.toHaveBeenCalled()
  await act(async () => intersect(true))
  expect(request).toHaveBeenCalledWith("session/visualization/read", {
    sessionId: "main",
    rolloutId: "main-rollout",
    turnId: "t",
    id: ref.id,
  })
  view.rerender(transcript({ sessionId: "side" }))
  await act(async () => intersect(true))
  expect(request).toHaveBeenLastCalledWith("session/visualization/read", {
    sessionId: "side",
    rolloutId: "side-rollout",
    turnId: "t",
    id: ref.id,
  })
  await act(async () =>
    pending.resolve({
      html: "<button>Main</button>",
      state: emptyVisualizationState,
    }),
  )
  expect(mount).toHaveBeenCalledTimes(1)
  const id = mount.mock.calls[0]?.[0]
  if (!id) throw new Error("No mounted visualization")
  expect(mount).toHaveBeenCalledWith(id, "<button>Side</button>")
  const notify = (event: VisualizationEvent) =>
    act(() => {
      for (const listener of listeners) listener(event)
    })
  notify({ id, kind: "height", value: 410 })
  const guest = view.container.querySelector("webview")
  const slot = guest?.parentElement
  expect(guest?.getAttribute("partition")).toBe(id)
  await act(async () => intersect(false))
  expect(bridge.update).toHaveBeenLastCalledWith(id, false, false)
  expect(guest?.isConnected).toBe(true)
  await act(async () => nearby(false))
  expect(guest?.isConnected).toBe(false)
  expect(slot?.style.height).toBe("410px")
  expect(close).toHaveBeenCalledWith(id)
  await act(async () => intersect(true))
  const next = mount.mock.calls[1]?.[0]
  if (!next) throw new Error("No remounted visualization")
  notify({ id: next, kind: "failed" })
  expect(close).toHaveBeenCalledWith(next)
  expect(screen.getByText("Visualization unavailable.")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "Restart visualization" }))
  await act(async () => intersect(true))
  notify({ id, kind: "failed" })
  expect(mount).toHaveBeenCalledTimes(3)
  fireEvent.click(screen.getByRole("button", { name: "Stop visualization" }))
  expect(close).toHaveBeenCalledWith(mount.mock.calls[2]?.[0])
  expect(listeners.size).toBe(0)
})
