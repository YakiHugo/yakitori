import { expect, it } from "vitest"
import {
  BrowserControlError,
  type BrowserRequest,
  type DesktopBrowser,
} from "../../src/protocol/desktop-browser.ts"
import type { JsonObject } from "../../src/protocol/events.ts"
import { RepeatedToolCalls } from "../../src/runtime/repeated-tool-calls.ts"
import { createPermissionGate } from "../../src/runtime/permission-gate.ts"
import { executeToolCalls } from "../../src/runtime/tool-execution.ts"
import { createToolExecutionGate } from "../../src/runtime/tool-execution-gate.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createVisibleFileObservations } from "../../src/runtime/tools/visible-file-observations.ts"
import { createBrowserActTool } from "../../src/server/browser-act-tool.ts"
import { createBrowserWaitTool } from "../../src/server/browser-wait-tool.ts"

const target = {
  tabId: "selected",
  instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
  webContentsId: 17,
}
const context = {
  workspaceRoot: "/workspace",
  threadId: "session",
  turnId: "turn",
}

it.each([
  ["browser_wait", { until: "download" }],
  ["browser_act", { action: "download", operation: "status" }],
  ["browser_act", { action: "download", operation: "wait" }],
] as const)(
  "detects repeated terminal download observations through %s %j and allows pending polls",
  async (name, parameters) => {
    const downloadId = "browser_download_00000000-0000-4000-8000-000000000001"
    let snapshot: JsonObject = { state: "armed", expired: false }
    const browser: DesktopBrowser = {
      async request(request) {
        if (request.action === "download_target") return { target }
        if (
          request.action === "download_status" ||
          request.action === "download_wait"
        )
          return { downloadId, ...snapshot }
        throw new Error(`Unexpected ${request.action}`)
      },
      async finishTurn() {},
      async closeSession() {},
    }
    const tool =
      name === "browser_wait"
        ? createBrowserWaitTool(browser)
        : createBrowserActTool(browser)
    const input = { ...parameters, downloadId }
    const calls = new RepeatedToolCalls()
    async function sample() {
      const result = await tool.execute(input, context)
      if (!result.ok) throw new Error(result.message)
      calls.observe(tool.toolName.name, input, tool.effect, result, {
        content: [{ type: "text", text: result.content }],
      })
      return calls.beforeSampling()
    }
    for (const state of ["armed", "progressing"]) {
      snapshot = { state, expired: state === "progressing" }
      for (let i = 0; i < 13; i++) expect(await sample()).toBeUndefined()
    }
    for (const state of ["interrupted", "cancelled", "completed", "armed"]) {
      snapshot = { state, expired: true }
      for (let i = 1; i < 12; i++) {
        const reminder = await sample()
        if (i === 3) expect(reminder).toContain("3 consecutive times")
      }
      await expect(sample()).rejects.toThrow("12 consecutive calls")
    }
  },
)

it("continues waiting for a page condition and counts repeated desktop failures", async () => {
  let disconnected = false
  const tool = createBrowserWaitTool({
    async request(request) {
      if (request.action === "target")
        return { target, url: "https://page.test" }
      if (disconnected)
        throw new BrowserControlError("browser_timeout", "Desktop timed out.")
      return { target, matched: false, timedOut: true }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const calls = new RepeatedToolCalls()
  const input = { until: "text", value: "ready" }
  async function sample() {
    const result = await tool.execute(input, context)
    calls.observe(tool.toolName.name, input, tool.effect, result, {
      content: [{ type: "text", text: result.content }],
    })
    return calls.beforeSampling()
  }
  for (let i = 0; i < 13; i++) expect(await sample()).toBeUndefined()
  disconnected = true
  for (let i = 1; i < 12; i++) await sample()
  await expect(sample()).rejects.toThrow("12 consecutive calls")
})

it("preflights all batch steps against one tab and stops at the first unconfirmed action", async () => {
  const actions: BrowserRequest[] = []
  const tool = createBrowserActTool({
    async request(request) {
      if (request.action === "target")
        return { target, url: "https://page.test" }
      actions.push(request)
      if (request.action === "click")
        throw new BrowserControlError(
          "browser_input_unconfirmed",
          "Pointer acknowledgement was lost.",
        )
      return { target, delivered: true }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const first = { action: "fill", ref: "e7", text: "value" }
  expect(
    await tool.execute(
      {
        action: "batch",
        steps: [first, { action: "click", tabId: "different", ref: "e3" }],
      },
      context,
    ),
  ).toMatchObject({ ok: false, code: "invalid_arguments" })
  expect(actions).toEqual([])
  expect(
    await tool.execute(
      {
        action: "batch",
        steps: [first, { action: "click", ref: "e3" }, first],
      },
      context,
    ),
  ).toMatchObject({
    ok: false,
    code: "browser_input_unconfirmed",
    content: expect.stringContaining('"completedSteps":1'),
  })
  expect(actions).toEqual([
    { action: "fill", target, reference: "e7", text: "value" },
    { action: "click", target, reference: "e3" },
  ])
})

it("waits for content only when a navigation or batch needs a follow-up snapshot", async () => {
  const tool = createBrowserActTool({
    async request(request) {
      if (request.action === "target")
        return {
          target: { ...target, tabId: request.tabId ?? target.tabId },
          url: "https://page.test/",
        }
      if (request.action === "observe")
        return { outline: request.waitForContent ? "settled" : "immediate" }
      return { target }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const url = "https://page.test/article",
    click = { action: "click", ref: "e1" }
  for (const [action, expected] of [
    [{ action: "navigate", url }, "settled"],
    [{ action: "new_tab", url, background: true }, "settled"],
    [{ action: "new_tab", background: true }, "immediate"],
    [{ action: "batch", steps: [click] }, "settled"],
    [click, "immediate"],
  ] as const) {
    expect(
      await tool.execute({ ...action, returnSnapshot: true }, context),
    ).toMatchObject({
      ok: true,
      output: { snapshot: { outline: expected } },
    })
  }
})

it("reports an unavailable history action as having no effect and preserves observed input navigation", async () => {
  const tool = createBrowserActTool({
    async request(request) {
      if (request.action === "target")
        return { target, url: "https://page.test/" }
      if (request.action === "back") return { target, dispatched: false }
      if (request.action === "click")
        return { target, delivered: true, effect: "navigated" }
      throw new Error("Unexpected browser action.")
    },
    async finishTurn() {},
    async closeSession() {},
  })
  expect(await tool.execute({ action: "back" }, context)).toMatchObject({
    ok: true,
    output: { dispatched: false, noEffect: true, effect: "none" },
  })
  expect(
    await tool.execute({ action: "click", ref: "e1" }, context),
  ).toMatchObject({
    ok: true,
    output: { delivered: true, effect: "navigated" },
  })
})

it("keeps the approved document even if another tab becomes active while the permission gate is open", async () => {
  let active = target
  const actions: BrowserRequest[] = []
  const browser = createBrowserActTool({
    async request(request) {
      if (request.action === "target")
        return {
          target: active,
          url: "https://a.test/private?token=secret",
          documentRevision: 5,
        }
      actions.push(request)
      return { delivered: true }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const registry = createToolRegistry([browser])
  const toolPlan = registry.finalize({
    enabledTrustedTools: new Set(["browser_act"]),
    customToolMode: "function",
    wireProtocol: "meta_dispatch",
  })
  const gate = createPermissionGate()
  let subject: string | undefined
  try {
    const results = await Array.fromAsync(
      executeToolCalls({
        ...context,
        rolloutId: "rollout",
        signal: new AbortController().signal,
        historyOutputBudget: { maxBytes: 12000, maxLines: 2000 },
        documentReading: { nativePdf: false, images: true },
        toolPlan,
        permissionGate: gate,
        recordToolStarted: async () => {},
        recordNestedToolResult: async () => {},
        publishPermissionEvent(event) {
          if (event.type !== "permission.requested") return
          subject = event.subject
          active = { ...target, tabId: "second", webContentsId: 23 }
          const { sessionId, turnId, permissionRequestId } = event
          gate.resolve({
            sessionId,
            turnId,
            permissionRequestId,
            behavior: "allow",
          })
        },
        permissionTimeoutMs: 5_000,
        approvalPolicy: "auto_file_tools",
        rolloutAssets: undefined,
        visibleFileObservations: createVisibleFileObservations(),
        toolExecutionGate: createToolExecutionGate(),
        reportOperationalFailure(cause) {
          throw cause
        },
        calls: [
          {
            type: "tool_call",
            id: "click",
            name: "use_tool",
            input: {
              tool_name: "browser_act",
              tool_input: { action: "click", ref: "e1" },
            },
          },
        ],
      }),
    )
    expect(results[0]?.result.ok).toBe(true)
    expect(subject).toContain("https://a.test")
    expect(subject).not.toContain("secret")
    expect(actions).toEqual([
      {
        action: "click",
        target: { ...target, documentRevision: 5 },
        reference: "e1",
      },
    ])
  } finally {
    await toolPlan.release()
    await registry.dispose()
  }
})

it("keeps separate close approvals when calls reuse one argument object", async () => {
  let active = target
  const closed: string[] = []
  const tool = createBrowserActTool({
    async request(request) {
      if (request.action === "target")
        return { target: active, url: "https://same.test/", documentRevision: 3 }
      if (request.action !== "close") throw new Error("Expected a close.")
      closed.push(request.target.tabId)
      return { closed: true }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const input = { action: "close_tab" }
  const first = { ...context, invocationKey: {} }
  const second = { ...context, invocationKey: {} }
  if (typeof tool.approvalRequirement !== "function")
    throw new Error("Missing approval.")
  await tool.approvalRequirement(input, first)
  active = { ...target, tabId: "other", webContentsId: 23 }
  await tool.approvalRequirement(input, second)
  await tool.execute(input, first)
  await tool.execute(input, second)
  expect(await tool.execute(input, first)).toMatchObject({
    ok: false,
    code: "browser_target_changed",
  })
  expect(closed).toEqual(["selected", "other"])
})

it("never retries a missing target against a later active tab", async () => {
  let available = false
  const tool = createBrowserActTool({
    async request(request) {
      if (available)
        return request.action === "target"
          ? { target, url: "https://unrelated.test/", documentRevision: 0 }
          : { closed: true }
      throw new BrowserControlError("browser_target_changed", "No active tab.")
    },
    async finishTurn() {},
    async closeSession() {},
  })
  const input = { action: "close_tab" }
  if (typeof tool.approvalRequirement !== "function")
    throw new Error("Missing approval.")
  await tool.approvalRequirement(input, context)
  available = true
  expect(await tool.execute(input, context)).toMatchObject({
    ok: false,
    code: "browser_target_changed",
  })
})

it("names local-file disclosures in browser approval and refuses a context-dependent upload target", async () => {
  const tool = createBrowserActTool({
    async request(request) {
      if (request.action === "target")
        return { target, url: "https://page.test/", documentRevision: 1 }
      throw new Error("An unspecified upload target must not be operated.")
    },
    async finishTurn() {},
    async closeSession() {},
  })
  if (typeof tool.approvalRequirement !== "function")
    throw new Error("Missing browser approval.")
  expect(
    await tool.approvalRequirement({ action: "click", ref: "e1" }, context),
  ).toMatchObject({
    kind: "approval",
    action: "browser_action",
    subject: "Browser: click https://page.test tabId=selected ref=e1",
  })
  for (const [action, operation] of [
    ["dialog", "inspect"],
    ["download", "status"],
    ["download", "wait"],
  ]) {
    expect(
      await tool.approvalRequirement({ action, operation }, context),
    ).toEqual({ kind: "none" })
  }
  expect(
    await tool.approvalRequirement(
      { action: "navigate", tabId: "selected", url: "https://page.test" },
      context,
    ),
  ).toMatchObject({
    kind: "approval",
    subject: expect.stringMatching(/selected.*https:\/\/page.test/),
  })
  expect(
    await tool.execute({ action: "download", operation: "unknown" }, context),
  ).toMatchObject({ ok: false, code: "invalid_arguments" })
  const upload = {
    action: "upload",
    ref: "e1",
    paths: ["/workspace/files"],
    directory: true,
  }
  expect(
    await tool.approvalRequirement({ ...upload, tabId: target.tabId }, context),
  ).toMatchObject({
    kind: "approval",
    action: "browser_file_upload",
    subject: expect.stringContaining("selected, ref e1"),
    reason: expect.stringMatching(/recursively.*\/workspace\/files/),
  })
  expect(await tool.execute(upload, context)).toMatchObject({
    ok: false,
    code: "invalid_arguments",
  })
})

it("preserves the failed chooser operation and reports its cleanup failure", async () => {
  const tool = createBrowserActTool({
    async request(request) {
      switch (request.action) {
        case "target":
          return { target, url: "https://page.test" }
        case "file_target":
          return { fromUrl: "https://page.test", fileInput: false }
        case "chooser_arm":
          return {}
        case "click":
          throw new BrowserControlError(
            "browser_input_unconfirmed",
            "Click acknowledgement lost.",
          )
        case "chooser_disarm":
          throw new BrowserControlError(
            "browser_cleanup_failed",
            "Chooser still armed.",
          )
        default:
          throw new Error("Unexpected browser request.")
      }
    },
    async finishTurn() {},
    async closeSession() {},
  })
  expect(
    await tool.execute(
      { action: "upload", tabId: target.tabId, ref: "e1", paths: ["file.txt"] },
      context,
    ),
  ).toMatchObject({
    ok: false,
    code: "browser_input_unconfirmed",
    desktopFailureCodes: [
      "browser_input_unconfirmed",
      "browser_cleanup_failed",
    ],
    content: expect.stringMatching(
      /Click acknowledgement lost.*Chooser still armed/,
    ),
  })
})
