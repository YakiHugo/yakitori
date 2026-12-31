import { afterEach, expect, it, vi } from "vitest"
import { getAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import { connectVisualization } from "../../src/gui/visualization-state.ts"
import {
  emptyVisualizationState,
  type VisualizationUpdateResult,
} from "../../src/protocol/visualization.ts"

const apiBase = "http://127.0.0.1:9123"
const address = {
  sessionId: "session",
  rolloutId: "history",
  turnId: "turn",
  id: "viz_1",
}
function choice(name: string, revision = 0, selection = true) {
  return {
    id: "mount",
    kind: "interaction" as const,
    revision,
    selection,
    content: {
      modelContent: selection ? name : "",
      privateContent: { field: name, open: String(!selection) },
    },
  }
}
function confirmed(
  name: string,
  revision: number,
  updated = true,
): VisualizationUpdateResult {
  return { updated, state: { revision, content: choice(name).content } }
}
function connect() {
  const restore = vi.fn(),
    offer = vi.fn(),
    failed = vi.fn()
  const client = connectVisualization(
    apiBase,
    address,
    emptyVisualizationState,
    restore,
    offer,
    failed,
  )
  return { ...client, restore, offer, failed }
}
afterEach(() => vi.restoreAllMocks())

it("coalesces complete forms during a burst, retaining the latest choice across private changes and acknowledging just the revision to the writer", async () => {
  const first = Promise.withResolvers<VisualizationUpdateResult>()
  const second = Promise.withResolvers<VisualizationUpdateResult>()
  const request = vi
    .spyOn(getAppRpcClient(apiBase), "request")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValueOnce(confirmed("D", 3))
    .mockResolvedValueOnce(confirmed("", 4))
  const main = connect(),
    side = connect()
  try {
    const writing = main.save(choice("A"))
    await main.save(choice("B"))
    await main.save(choice("C"))
    await main.save(choice("C", 0, false))
    await side.save(choice("obsolete"))
    first.resolve(confirmed("A", 1))
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    expect(request).toHaveBeenLastCalledWith("session/visualization/update", {
      ...address,
      revision: 1,
      content: {
        privateContent: { field: "C", open: "true" },
        modelContent: "C",
      },
    })
    await main.save(choice("D"))
    second.resolve(confirmed("C", 2))
    await writing
    expect(request).toHaveBeenLastCalledWith("session/visualization/update", {
      ...address,
      revision: 2,
      content: choice("D").content,
    })
    expect(main.restore.mock.lastCall?.[0]).toEqual({
      revision: 3,
      privateContent: {},
    })
    expect(side.restore.mock.lastCall?.[0]).toEqual({
      revision: 3,
      privateContent: { field: "D", open: "false" },
    })
    expect(side.offer).not.toHaveBeenCalled()
    expect(main.offer.mock.calls).toEqual([["D", 3]])
    await main.save(choice("", 3))
    expect(main.offer).toHaveBeenLastCalledWith("", 4)
  } finally {
    main.disconnect()
    side.disconnect()
  }
})

it("recovers a stale edit from the server without attaching it and drops an acknowledged offer if the pane has closed", async () => {
  const last = Promise.withResolvers<VisualizationUpdateResult>()
  const request = vi
    .spyOn(getAppRpcClient(apiBase), "request")
    .mockResolvedValueOnce(confirmed("newer", 6, false))
    .mockReturnValueOnce(last.promise)
  const main = connect(),
    side = connect()
  try {
    await main.save(choice("late"))
    await side.save(choice("also late"))
    expect(request).toHaveBeenCalledTimes(1)
    expect(main.restore.mock.lastCall?.[0]).toEqual({
      revision: 6,
      privateContent: choice("newer").content.privateContent,
    })
    const writing = main.save(choice("saved", 6))
    main.disconnect()
    last.resolve(confirmed("saved", 7))
    await writing
    expect(side.restore.mock.lastCall?.[0]).toEqual({
      revision: 7,
      privateContent: choice("saved").content.privateContent,
    })
    expect(main.offer).not.toHaveBeenCalled()
    expect(side.offer).not.toHaveBeenCalled()
  } finally {
    main.disconnect()
    side.disconnect()
  }
})

it("rolls peers back to the last confirmed state after a partial save failure", async () => {
  const first = Promise.withResolvers<VisualizationUpdateResult>()
  vi.spyOn(getAppRpcClient(apiBase), "request")
    .mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(Error("offline"))
  const main = connect(),
    side = connect()
  try {
    const writing = main.save(choice("A"))
    await main.save(choice("B"))
    first.resolve(confirmed("A", 1))
    await writing
    expect(main.failed).toHaveBeenCalledOnce()
    expect(main.offer).not.toHaveBeenCalled()
    expect(side.restore.mock.lastCall?.[0]).toEqual({
      revision: 1,
      privateContent: choice("A").content.privateContent,
    })
  } finally {
    main.disconnect()
    side.disconnect()
  }
})
