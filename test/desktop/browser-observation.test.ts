import { EventEmitter } from "node:events"
import type { WebContents } from "electron"
import { expect, it } from "vitest"
import { browserAccessibility } from "../../src/desktop/browser-accessibility.ts"
import { BrowserDocumentConnection } from "../../src/desktop/browser-observation.ts"

async function observeBrowserDocument(
  contents: WebContents,
  signal: AbortSignal,
) {
  const connection = new BrowserDocumentConnection(contents)
  try {
    return await connection.observe(signal)
  } finally {
    await connection.close()
  }
}

function fixture(
  options: {
    changed?: boolean
    blocked?: boolean
    nodes?: unknown[]
    devTools?: boolean
    url?: string
    stalledText?: boolean
    emptyReadyPage?: boolean
    failDetach?: boolean
  } = {},
) {
  let attached = false,
    frames = 0,
    detached = 0,
    samples = 0
  const started = Promise.withResolvers<void>(),
    events = new EventEmitter()
  const contents = {
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    isDevToolsOpened: () => options.devTools ?? false,
    getURL: () => options.url ?? "https://owned.test/",
    debugger: {
      on: events.on.bind(events),
      off: events.off.bind(events),
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        if (options.failDetach) throw new Error("Detach failed")
        attached = false
        detached++
        events.emit("detach", {}, "target_closed")
      },
      async sendCommand(method: string) {
        if (method === "Page.getFrameTree")
          return {
            frameTree: {
              frame: {
                id: "main",
                loaderId:
                  options.changed && frames++ ? "replacement" : "original",
                url: "https://owned.test/",
              },
            },
          }
        if (
          (options.stalledText || options.emptyReadyPage) &&
          method === "Page.createIsolatedWorld"
        )
          return { executionContextId: 1 }
        if (options.emptyReadyPage && method === "Runtime.evaluate") {
          if (++samples > 1)
            throw new Error(
              "Already ready, waiting for body text would stall the snapshot",
            )
          return {
            result: {
              value: { state: "complete", length: 0, placeholder: false },
            },
          }
        }
        if (options.stalledText && method === "Runtime.evaluate")
          return new Promise(() => {})
        if (method === "Accessibility.getFullAXTree") {
          started.resolve()
          if (options.blocked) return new Promise(() => {})
          return {
            nodes: options.nodes ?? [
              {
                nodeId: "input",
                role: { value: "textbox" },
                name: { value: "Owned field" },
                value: { value: "hello" },
                backendDOMNodeId: 31,
                properties: [{ name: "focused", value: { value: true } }],
              },
            ],
          }
        }
        throw new Error(`Unexpected CDP command: ${method}`)
      },
    },
  }
  return {
    contents: contents as unknown as WebContents,
    started: started.promise,
    detached: () => detached,
    attached: () => attached,
    takeDebugger: () => {
      events.emit("detach", {}, "replaced_with_devtools")
      attached = true
    },
    allowDetach: () => {
      options.failDetach = false
    },
  }
}

it("refuses navigation replacement before returning accessibility content", async () => {
  const f = fixture({ changed: true })
  await expect(
    observeBrowserDocument(f.contents, new AbortController().signal),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
  expect(f.detached()).toBe(1)
  expect(f.attached()).toBe(false)
})

it("detaches and rejects cancellation while a read-only CDP command is pending", async () => {
  const f = fixture({ blocked: true }),
    cancellation = new AbortController()
  const observation = observeBrowserDocument(f.contents, cancellation.signal)
  await f.started
  cancellation.abort()
  await expect(observation).rejects.toMatchObject({ code: "browser_cancelled" })
  expect(f.detached()).toBe(1)
})

it("bounds large AX output and reports primitive control state and clipped text", async () => {
  const f = fixture({
    nodes: Array.from({ length: 1500 }, (_, index) => ({
      nodeId: `node_${index}`,
      role: { value: "checkbox" },
      name: { value: index === 0 ? "x".repeat(3000) : "Checked option" },
      properties: [{ name: "checked", value: { value: "true" } }],
    })),
  })
  const result = await observeBrowserDocument(
    f.contents,
    new AbortController().signal,
  )
  expect(result.truncated).toBe(true)
  expect(Array.isArray(result.nodes) && result.nodes.length <= 1000).toBe(true)
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(512 * 1024)
  const nodes = result.nodes as {
    name: string
    properties: { checked: string }
  }[]
  expect(nodes[0]?.name.length).toBe(384)
  expect(nodes[0]?.properties.checked).toBe("true")
})

it("folds ignored and anonymous containers before applying the outline budget", () => {
  const ignored = Array.from({ length: 1500 }, (_, index) => ({
    nodeId: `ignored_${index}`,
    parentId: "nav",
    ignored: true,
  }))
  let next = 0
  const result = browserAccessibility(
    {
      nodes: [
        ...ignored,
        {
          nodeId: "nav",
          role: { value: "navigation" },
          name: { value: "Menu" },
          backendDOMNodeId: 10,
        },
        { nodeId: "group", parentId: "nav", role: { value: "generic" } },
        {
          nodeId: "link",
          parentId: "group",
          role: { value: "link" },
          name: { value: "Docs" },
          backendDOMNodeId: 12,
        },
        {
          nodeId: "other",
          role: { value: "paragraph" },
          name: { value: "Unused text" },
        },
      ],
    },
    { frameId: "main", documentId: "doc", url: "https://owned.test/" },
    () => `e${++next}`,
    { interactiveOnly: true },
  )
  expect(result.outline).toBe('[e1] navigation "Menu"\n  [e2] link "Docs"')
  expect(result.truncated).toBe(false)
  expect(result.references.get("e2")?.backendNodeId).toBe(12)
})

it("leaves user DevTools attached instead of taking its debugger session", async () => {
  const f = fixture({ devTools: true })
  await expect(
    observeBrowserDocument(f.contents, new AbortController().signal),
  ).rejects.toMatchObject({ code: "browser_busy" })
  expect(f.detached()).toBe(0)
})

it("retains its debugger across observations and releases it explicitly", async () => {
  const f = fixture(),
    connection = new BrowserDocumentConnection(f.contents)
  try {
    await connection.observe(new AbortController().signal)
    expect(f.attached()).toBe(true)
    await connection.observe(new AbortController().signal)
    expect(f.attached()).toBe(true)
  } finally {
    await connection.close()
  }
  expect(f.attached()).toBe(false)
  expect(f.detached()).toBe(1)
})

it("never detaches a debugger installed by the user after ownership was lost", async () => {
  const f = fixture(),
    connection = new BrowserDocumentConnection(f.contents)
  f.takeDebugger()
  await expect(
    connection.observe(new AbortController().signal),
  ).rejects.toMatchObject({ code: "browser_unavailable" })
  await connection.close()
  expect(f.attached()).toBe(true)
  expect(f.detached()).toBe(0)
})

it("reports failed cleanup and allows a later close to confirm release", async () => {
  const f = fixture({ failDetach: true }),
    connection = new BrowserDocumentConnection(f.contents)
  await expect(connection.close()).rejects.toThrow("Detach failed")
  expect(f.attached()).toBe(true)
  f.allowDetach()
  await connection.close()
  expect(f.attached()).toBe(false)
})

it("offers input references only for text controls, including when a label has the same name", async () => {
  const f = fixture({
    nodes: [
      {
        nodeId: "label",
        backendDOMNodeId: 30,
        role: { value: "StaticText" },
        name: { value: "Owned field" },
      },
      {
        nodeId: "field",
        backendDOMNodeId: 31,
        role: { value: "textbox" },
        name: { value: "Owned field" },
      },
    ],
  })
  const result = await observeBrowserDocument(
    f.contents,
    new AbortController().signal,
  )
  const nodes = result.nodes as Record<string, unknown>[]
  expect(nodes[0]).not.toHaveProperty("ref")
  expect(nodes[1]).toMatchObject({
    ref: expect.stringMatching(/^e[1-9][0-9]*$/),
    role: "textbox",
  })
})

it("returns controls on the first ready document even with no rendered text", async () => {
  const f = fixture({ emptyReadyPage: true })
  const connection = new BrowserDocumentConnection(f.contents)
  try {
    const result = await connection.observe(
      new AbortController().signal,
      undefined,
      {
        waitForContent: true,
      },
    )
    expect(result.outline).toContain("Owned field")
  } finally {
    await connection.close()
  }
})

it("releases a provisional blank tab when its content wait is cancelled", async () => {
  const f = fixture({ url: "about:blank" })
  const controller = new AbortController()
  const connection = new BrowserDocumentConnection(f.contents, undefined, {
    waitForContent: true,
  })
  const wait = connection.waitForPageContent(controller.signal)
  controller.abort()
  await expect(wait).rejects.toThrow()
  expect(f.attached()).toBe(false)
})

it("releases a stalled renderer probe at the content-readiness deadline", async () => {
  const f = fixture({ stalledText: true })
  const connection = new BrowserDocumentConnection(f.contents)
  await expect(
    connection.waitForPageContent(new AbortController().signal),
  ).rejects.toMatchObject({ code: "browser_unready" })
  expect(f.attached()).toBe(false)
})
