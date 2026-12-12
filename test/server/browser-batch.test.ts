import { expect, it } from "vitest"
import {
  BrowserControlError,
  type DesktopBrowser,
} from "../../src/protocol/desktop-browser.ts"
import { createBrowserActTool } from "../../src/server/browser-act-tool.ts"
import { BrowserControl } from "../../src/server/browser-control.ts"

const target = {
  tabId: "page",
  webContentsId: 12,
  instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
}
const start = "https://start.test/",
  destination = "https://next.test/",
  click = { action: "click", ref: "e1" }
const context = {
  workspaceRoot: "/workspace",
  threadId: "session",
  turnId: "turn",
}

function fixture(request: DesktopBrowser["request"]) {
  return createBrowserActTool({
    request,
    async finishTurn() {},
    async closeSession() {},
  })
}

it("preflights terminal reads, waits, and forbidden actions before any earlier input", async () => {
  const tool = fixture(async (request) => {
    if (request.action === "target") return { target, url: start }
    throw new Error("Input ran before the later step was validated.")
  })
  for (const steps of [
    [click, { action: "upload" }],
    [click, { action: "download", operation: "arm" }],
    [click, { action: "dialog", operation: "answer" }],
    [click, { action: "wait", until: "download" }],
    [click, { action: "wait", until: "url", value: "(foo)", regex: true }],
    [click, { action: "snapshot" }, click],
    [click, { action: "text", limit: 201 }],
    [click, { action: "navigate", url: "file:///private" }],
    [click, { action: "navigate", url: start + "文".repeat(1000) }],
    [click, { action: "navigate", url: destination, fromUrl: start }],
    [click, { action: "snapshot", target }],
  ]) {
    expect(
      await tool.execute({ action: "batch", steps }, context),
    ).toMatchObject({ ok: false, code: "invalid_arguments" })
  }
  expect(
    await tool.execute(
      {
        action: "batch",
        steps: [click, { action: "text" }],
        returnSnapshot: true,
      },
      context,
    ),
  ).toMatchObject({ ok: false, code: "invalid_arguments" })
})

it("navigates from the actual page after a click and returns the final snapshot once", async () => {
  const afterClick = "https://redirected.test/"
  let url = start,
    observations = 0
  const revisions: (number | undefined)[] = []
  const tool = fixture(async (request) => {
    if ("target" in request) revisions.push(request.target.documentRevision)
    switch (request.action) {
      case "target":
        return { target, url, documentRevision: url === start ? 0 : 1 }
      case "click":
        url = afterClick
        return {
          target: { ...target, documentRevision: 1 },
          effect: "navigated",
        }
      case "navigate":
        if (
          request.target.instanceId !== target.instanceId ||
          request.fromUrl !== afterClick
        )
          throw new Error("Wrong source document for navigation.")
        url = request.url
        return { target, loaded: true, url }
      case "wait":
        return { target, matched: request.value === url, url }
      case "observe":
        if (!request.waitForContent || !request.interactiveOnly)
          throw new Error("Missing final snapshot options.")
        observations++
        return {
          target,
          outline: "</browser-action-result>",
          nodes: [{ ref: "e9" }],
        }
      default:
        throw new Error(`Unexpected ${request.action}`)
    }
  })
  const input = {
    action: "batch",
    tabId: target.tabId,
    returnSnapshot: true,
    steps: [
      click,
      { action: "navigate", url: destination },
      { action: "wait", until: "url", value: destination },
      { action: "snapshot", interactiveOnly: true },
    ],
  }
  if (typeof tool.approvalRequirement !== "function")
    throw new Error("Missing approval.")
  expect(await tool.approvalRequirement(input, context)).toMatchObject({
    kind: "approval",
    action: "browser_action",
    reason: expect.stringContaining(destination),
  })
  const result = await tool.execute(input, context)
  expect(revisions).toEqual([0, 1, undefined, undefined])
  expect(result).toMatchObject({
    ok: true,
    output: {
      tabId: target.tabId,
      completedSteps: 4,
      steps: [
        { action: "click", effect: "navigated" },
        { action: "navigate", url: destination },
        { action: "wait", matched: true },
        { action: "snapshot" },
      ],
      snapshot: { tabId: target.tabId, outline: "</browser-action-result>" },
    },
  })
  expect(result.content).toContain("\\u003c/browser-action-result\\u003e")
  expect(result.content).not.toContain('"nodes"')
  expect(observations).toBe(1)
})

it("returns paged text as a final read in the requested frame", async () => {
  const frameRef = "browser_frame_00000000-0000-4000-8000-000000000001"
  const tool = fixture(async (request) => {
    if (request.action === "target") return { target, url: start }
    if (
      request.action === "text" &&
      request.frameReference === frameRef &&
      request.offset === 2 &&
      request.limit === 1 &&
      request.waitForContent
    )
      return { target, text: "third block", nextOffset: 3 }
    throw new Error("Unexpected read.")
  })
  expect(
    await tool.execute(
      {
        action: "batch",
        steps: [{ action: "text", frameRef, offset: 2, limit: 1 }],
      },
      context,
    ),
  ).toMatchObject({
    ok: true,
    output: {
      completedSteps: 1,
      steps: [{ action: "text", text: "third block", nextOffset: 3 }],
    },
  })
})

it("stops after an unmatched wait and preserves earlier successful input", async () => {
  const tool = fixture(async (request) => {
    if (request.action === "target") return { target, url: start }
    if (request.action === "click")
      return { target, dispatched: true, effect: "changed" }
    if (request.action === "wait")
      return { target, matched: false, timedOut: true }
    throw new Error("The step after a timed-out wait must not run.")
  })
  expect(
    await tool.execute(
      {
        action: "batch",
        returnSnapshot: true,
        steps: [
          click,
          { action: "wait", until: "text", value: "saved", timeoutMs: 100 },
          { action: "navigate", url: destination },
        ],
      },
      context,
    ),
  ).toMatchObject({
    ok: false,
    code: "browser_wait_timeout",
    desktopFailureCodes: ["browser_wait_timeout"],
    output: {
      completedSteps: 1,
      steps: [{ action: "click", effect: "changed" }],
      failedStep: { action: "wait", matched: false, timedOut: true },
    },
  })
})

it.each([
  true,
  false,
])("never adopts a replacement document between authorized navigations (receipt available %s)", async (confirmed) => {
  let navigations = 0
  const tool = fixture(async (request) => {
    if (request.action === "target")
      return { target, url: start, documentRevision: 0 }
    if (request.action === "wait")
      return { target, matched: true, url: destination }
    if (request.action !== "navigate") throw new Error("Expected navigation.")
    if (navigations) {
      if (confirmed && request.target.documentRevision === 1)
        throw new BrowserControlError(
          "browser_target_changed",
          "Same URL reloaded.",
        )
      throw new Error("The replacement document must not be authorized.")
    }
    navigations++
    return {
      target: confirmed ? { ...target, documentRevision: 1 } : target,
      url: destination,
    }
  })
  const input = {
    action: "batch",
    steps: [
      { action: "navigate", url: destination },
      { action: "wait", until: "url", value: destination },
      { action: "navigate", expectedUrl: destination, url: start },
    ],
  }
  if (typeof tool.approvalRequirement !== "function")
    throw new Error("Missing approval.")
  await tool.approvalRequirement(input, context)
  expect(await tool.execute(input, context)).toMatchObject({
    ok: false,
    code: "browser_target_changed",
    output: { completedSteps: 2, failedStep: { action: "navigate" } },
  })
})

it("can observe delayed navigation after a click without authorizing input on a replacement document", async () => {
  let changed = false
  const tool = fixture(async (request) => {
    if (request.action === "target")
      return { target, url: start, documentRevision: 2 }
    if ("target" in request && changed && request.target.documentRevision === 2)
      throw new BrowserControlError(
        "browser_target_changed",
        "Document changed.",
      )
    if (request.action === "click" && !changed) {
      changed = true
      return { target, delivered: true, effect: "none" }
    }
    if (request.action === "wait")
      return { target, matched: true, url: destination }
    throw new Error("Input reached another document.")
  })
  const input = {
    action: "batch",
    steps: [click, { action: "wait", until: "url", value: destination }, click],
  }
  if (typeof tool.approvalRequirement !== "function")
    throw new Error("Missing approval.")
  await tool.approvalRequirement(input, context)
  expect(await tool.execute(input, context)).toMatchObject({
    ok: false,
    code: "browser_target_changed",
    output: { completedSteps: 2, failedStep: { action: "click" } },
  })
})

it("keeps the original target when earlier input replaces a tab or invalidates a ref", async () => {
  let replaced = false
  const tool = fixture(async (request) => {
    if (request.action === "target")
      return {
        documentRevision: 0,
        target: replaced
          ? {
              ...target,
              webContentsId: 18,
              instanceId: "browser_target_00000000-0000-4000-8000-000000000002",
            }
          : target,
        url: start,
      }
    if (request.action === "click") {
      replaced = true
      return { target, delivered: true }
    }
    if (request.action === "fill")
      throw new BrowserControlError("browser_reference_stale", "Ref expired.")
    throw new Error("The replacement tab must not receive navigation.")
  })
  for (const [step, code] of [
    [{ action: "navigate", url: destination }, "browser_target_changed"],
    [{ action: "fill", ref: "e9", text: "value" }, "browser_reference_stale"],
  ] as const) {
    replaced = false
    expect(
      await tool.execute({ action: "batch", steps: [click, step] }, context),
    ).toMatchObject({
      ok: false,
      code,
      output: { completedSteps: 1, failedStep: { action: step.action, code } },
    })
  }
})

it("preserves completed input when the turn is cancelled between batch steps", async () => {
  const controller = new AbortController()
  const owner = { sessionId: context.threadId, turnId: context.turnId }
  const control = new BrowserControl({
    async request(request) {
      if (request.action === "target") return { target, url: start }
      if (request.action === "click") {
        controller.abort()
        return { target, delivered: true }
      }
      throw new Error("Cancelled input reached the desktop.")
    },
    async finishTurn() {},
    async closeSession() {},
  })
  control.track(owner, async () => {})
  const tool = createBrowserActTool(control)
  try {
    expect(
      await tool.execute(
        {
          action: "batch",
          steps: [click, { action: "fill", ref: "e2", text: "example" }],
        },
        { ...context, signal: controller.signal },
      ),
    ).toMatchObject({
      ok: false,
      code: "browser_cancelled",
      output: {
        completedSteps: 1,
        steps: [{ action: "click", delivered: true }],
        failedStep: { action: "fill", code: "browser_cancelled" },
      },
    })
  } finally {
    await control.finishTurn(owner)
  }
})
