import { EventEmitter } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { type BrowserWindow, clipboard } from "electron"
import { beforeEach, expect, it, vi } from "vitest"
import { registerWorkspaceBrowser } from "../../src/desktop/workspace-browser.ts"
import type {
  BrowserRequest,
  BrowserTarget,
} from "../../src/protocol/desktop-browser.ts"
import { parseBrowserNavigationRequest } from "../../src/protocol/desktop-browser.ts"

type IpcEvent = { sender: unknown; senderFrame: unknown }
type Handler = (event: IpcEvent, input: unknown) => unknown
type ContextMenu = Array<{ label?: string; click?: () => void }>
const englishMenuLabels = {
  add: "Add to conversation",
  chat: "Ask in side chat",
  copy: "Copy",
  back: "Back",
  forward: "Forward",
  reload: "Reload",
}
const chineseMenuLabels = {
  add: "添加到对话",
  chat: "在侧边聊天中询问",
  copy: "复制",
  back: "后退",
  forward: "前进",
  reload: "重新加载",
}
const electron = vi.hoisted(() => ({
  configureNextView: vi.fn<() => void>(),
  handlers: new Map<string, Handler>(),
  views: [] as Array<{
    options: unknown
    webContents: EventEmitter & {
      id: number
      url: string
      getURL(): string
      isLoadingMainFrame(): boolean
      loadURL(url: string): Promise<void>
      stop: ReturnType<typeof vi.fn>
      reload: ReturnType<typeof vi.fn>
      close: ReturnType<typeof vi.fn>
      setIgnoreMenuShortcuts: ReturnType<typeof vi.fn>
      setWindowOpenHandler: ReturnType<typeof vi.fn>
      isFocused: ReturnType<typeof vi.fn>
      capturePage: ReturnType<typeof vi.fn>
    }
    setVisible: ReturnType<typeof vi.fn>
    getVisible(): boolean
    setBounds: ReturnType<typeof vi.fn>
  }>,
  menu: undefined as ContextMenu | undefined,
  profile: {
    on: vi.fn(),
    off: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
  },
}))
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events")
  return {
    ipcMain: {
      handle: (name: string, handler: Handler) =>
        electron.handlers.set(name, handler),
      removeHandler: (name: string) => electron.handlers.delete(name),
    },
    clipboard: { writeText: vi.fn() },
    session: { fromPartition: () => electron.profile },
    Menu: {
      buildFromTemplate: (menu: ContextMenu) => ({
        popup: () => {
          electron.menu = menu
        },
      }),
    },
    WebContentsView: class {
      webContents = Object.assign(new EventEmitter(), {
        id: electron.views.length + 1,
        url: "",
        getURL() {
          return this.url
        },
        getTitle: () => "Example",
        getZoomFactor: () => 1,
        isLoading: () => false,
        isLoadingMainFrame: () => false,
        isDestroyed: () => false,
        setIgnoreMenuShortcuts: vi.fn(),
        isFocused: vi.fn(() => false),
        capturePage: vi.fn(async () => ({
          toDataURL: () => "data:image/png;base64,cGFnZQ==",
        })),
        navigationHistory: {
          canGoBack: () => false,
          canGoForward: () => false,
        },
        setWindowOpenHandler: vi.fn(),
        close: vi.fn(),
        stop: vi.fn(),
        reload: vi.fn(),
        async loadURL(url: string) {
          this.url = url
        },
      })
      visible = false
      setVisible = vi.fn((visible: boolean) => {
        this.visible = visible
      })
      getVisible() {
        return this.visible
      }
      setBounds = vi.fn()
      constructor(public options: unknown) {
        electron.views.push(this)
        electron.configureNextView()
      }
    },
  }
})

beforeEach(() => {
  electron.configureNextView.mockReset()
  electron.profile.on.mockClear()
  electron.profile.off.mockClear()
  electron.handlers.clear()
  electron.views.length = 0
  electron.menu = undefined
  vi.mocked(clipboard.writeText).mockClear()
})

function setup(
  menuLabels?: typeof englishMenuLabels,
  developerToolsEnabled = () => false,
) {
  const mainFrame = {}
  const sent = vi.fn()
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    send: sent,
    isDestroyed: () => false,
    getZoomFactor: () => 1,
    focus: vi.fn(),
  })
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    webContents,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentBounds: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
  })
  const controller = registerWorkspaceBrowser(
    window as unknown as BrowserWindow,
    developerToolsEnabled,
  )
  const browser = {
    ...controller,
    request: (input: BrowserRequest, signal?: AbortSignal) =>
      controller.request(
        input,
        {
          sessionId: "session_owned",
          turnId: "turn_owned",
        },
        signal,
      ),
  }
  const event = { sender: webContents, senderFrame: mainFrame }
  function call(name: string, input: unknown, sender = event) {
    const handler = electron.handlers.get(`yakitori:browser-${name}`)
    if (!handler) throw new Error("Missing browser IPC handler")
    return handler(sender, input)
  }
  if (menuLabels) call("set-context-menu-labels", menuLabels)
  return { call, window, sent, event, browser, controller }
}

it.each([
  "cancel",
  "navigation failure",
  "close failure",
] as const)("disposes an unpublished read after %s and retains ownership until native close is confirmed", async (scenario) => {
  const { browser, call, sent } = setup()
  call("create", { tabId: "original", url: "https://original.test/" })
  const started = Promise.withResolvers<void>()
  const navigation = Promise.withResolvers<void>()
  const closing = Promise.withResolvers<void>()
  const cancellation = new AbortController()
  const owner = { sessionId: "session_owned", turnId: "turn_owned" }
  const tabId = "agent_tab_read"
  let destroyed = false
  electron.configureNextView.mockImplementationOnce(() => {
    const page = electron.views.at(-1)?.webContents
    if (!page) throw new Error("Missing read view")
    const events = new EventEmitter()
    let attached = false
    Object.assign(page, {
      isDevToolsOpened: () => false,
      isDestroyed: () => destroyed,
      debugger: Object.assign(events, {
        isAttached: () => attached,
        attach: () => {
          attached = true
        },
        detach: () => {
          attached = false
          events.emit("detach")
        },
      }),
      loadURL: () => {
        started.resolve()
        return navigation.promise
      },
    })
    page.close.mockImplementation(() => {
      closing.resolve()
      if (scenario === "close failure" && page.close.mock.calls.length === 1)
        throw new Error("Native close failed")
      if (scenario !== "cancel") {
        destroyed = true
        page.emit("destroyed")
      }
    })
  })
  const reading = browser.request(
    {
      action: "read_url",
      tabId,
      url: "https://pending.test/",
      keep: true,
    },
    cancellation.signal,
  )
  const result = expect(reading).rejects.toMatchObject(
    scenario === "close failure"
      ? { code: "browser_cleanup_failed" }
      : scenario === "navigation failure"
        ? { code: "browser_navigation_unconfirmed" }
        : { name: "AbortError" },
  )
  await started.promise
  expect((await browser.request({ action: "target" })).target).toMatchObject({
    tabId: "original",
  })
  await expect(
    browser.request({ action: "target", tabId }),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
  if (scenario === "cancel") cancellation.abort()
  else
    navigation.reject(
      Object.assign(new Error("Unreachable host"), { errno: -105 }),
    )
  await closing.promise
  if (scenario === "cancel") {
    // The ID is still reserved between close() and Electron's destroyed event.
    await expect(
      browser.request({ action: "new_tab", tabId }),
    ).rejects.toMatchObject({ code: "browser_busy" })
    destroyed = true
    electron.views[1]?.webContents.emit("destroyed")
    navigation.reject(Object.assign(new Error("Load cancelled"), { errno: -3 }))
  }
  await result
  if (scenario === "close failure") {
    expect(destroyed).toBe(false)
    await browser.finishTurn(owner)
  }
  expect(destroyed).toBe(true)
  expect(sent.mock.calls.some(([, state]) => state?.tabId === tabId)).toBe(
    false,
  )
  expect((await browser.request({ action: "list" })).tabs).toHaveLength(1)
})

it("displays only an exact current target through the trusted renderer claim and reports native visibility", async () => {
  const { call, browser, sent, event, window } = setup()
  call("create", { tabId: "owned", url: "https://owned.test/" })
  const listed = await browser.request({ action: "list" })
  const target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  if (!target) throw new Error("Missing owned target")
  await expect(
    browser.request({ action: "show", target, fromUrl: "https://old.test/" }),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
  expect(
    sent.mock.calls.some(
      ([channel]) => channel === "yakitori:browser-show-request",
    ),
  ).toBe(false)
  const result = browser.request({
    action: "show",
    target,
    fromUrl: "https://owned.test/",
  })
  const request = sent.mock.calls.find(
    ([channel]) => channel === "yakitori:browser-show-request",
  )?.[1] as
    | { requestId: string; tabId: string; ownerSessionId: string }
    | undefined
  if (!request) throw new Error("Missing show request")
  expect(request).toMatchObject({
    tabId: "owned",
    ownerSessionId: "session_owned",
  })
  expect(() =>
    call(
      "show-claim",
      { requestId: request.requestId },
      { ...event, senderFrame: {} },
    ),
  ).toThrow()
  expect(call("show-claim", { requestId: request.requestId })).toBe(true)
  call("viewport", {
    tabId: "owned",
    visible: true,
    x: 0,
    y: 0,
    width: 500,
    height: 400,
  })
  expect(
    call("show-complete", { requestId: request.requestId, result: "applied" }),
  ).toBe(true)
  expect(await result).toEqual({
    target,
    selectionApplied: true,
    visible: true,
  })
  expect(window.webContents.focus).not.toHaveBeenCalled()
  await browser.finishTurn({ sessionId: "session_owned", turnId: "turn_owned" })
})

it("never observes another owned tab or a replacement under the same tab ID", async () => {
  const { call, browser } = setup()
  call("create", { tabId: "first", url: "https://first.test" })
  call("create", { tabId: "second", url: "https://second.test" })
  const listed = await browser.request({ action: "list" })
  expect(listed).toMatchObject({
    tabs: [
      { target: { tabId: "first", webContentsId: 1 } },
      { target: { tabId: "second", webContentsId: 2 } },
    ],
  })
  const target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  if (!target) throw new Error("Missing first owned target")
  await expect(
    browser.request({
      action: "observe",
      target: { ...target, webContentsId: 2 },
    }),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
  call("close", { tabId: "first" })
  call("create", { tabId: "first", url: "https://replacement.test" })
  // A new desktop process can reuse WebContents IDs. The lifetime nonce must
  // still reject a previously listed target even when both correlated IDs match.
  const replacement = electron.views.at(-1)
  if (!replacement) throw new Error("Missing replacement view")
  replacement.webContents.id = target.webContentsId
  await expect(
    browser.request({
      action: "observe",
      target,
    }),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
})

it("bounds catalog replies without making later browser targets unreachable", async () => {
  const { call, browser } = setup()
  for (let i = 0; i < 40; i++)
    call("create", {
      tabId: `owned_${i}`,
      url: `https://owned.test/${"x".repeat(8192)}`,
    })
  const first = await browser.request({ action: "list" })
  expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThan(300 * 1024)
  expect(typeof first.nextOffset).toBe("number")
  if (typeof first.nextOffset !== "number")
    throw new Error("Missing continuation offset")
  const second = await browser.request({
    action: "list",
    offset: first.nextOffset,
  })
  const entries = [
    ...(first.tabs as { target: { tabId: string } }[]),
    ...(second.tabs as { target: { tabId: string } }[]),
  ]
  expect(new Set(entries.map((entry) => entry.target.tabId)).size).toBe(40)
})

it("rejects remote frames and non-web URLs before navigation", () => {
  const { call, event } = setup()
  expect(() =>
    call("create", { tabId: "a" }, { ...event, senderFrame: {} }),
  ).toThrow("untrusted")
  expect(electron.views).toHaveLength(0)
  call("create", { tabId: "a", url: "https://example.com" })
  expect(() =>
    call("navigate", { tabId: "a", url: "file:///etc/passwd" }),
  ).toThrow("HTTP")
  expect(() =>
    call("navigate", { tabId: "a", url: "javascript:alert(1)" }),
  ).toThrow("HTTP")
  expect(electron.views[0]?.webContents.getURL()).toBe("https://example.com/")
})

it("isolates remote pages and keeps their native viewport inside the app", () => {
  const { call } = setup()
  call("create", { tabId: "a" })
  expect(electron.views[0]?.options).toMatchObject({
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  })
  expect(electron.views[0]?.options).not.toHaveProperty(
    "webPreferences.preload",
  )
  call("viewport", {
    tabId: "a",
    visible: true,
    x: 900,
    y: 700,
    width: 1000,
    height: 1000,
  })
  expect(electron.views[0]?.setBounds).toHaveBeenLastCalledWith({
    x: 900,
    y: 700,
    width: 100,
    height: 100,
  })
  expect(electron.views[0]?.setVisible).toHaveBeenLastCalledWith(false)
  call("viewport", {
    tabId: "a",
    visible: false,
    x: 900,
    y: 700,
    width: 100,
    height: 100,
  })
  expect(electron.views[0]?.setVisible).toHaveBeenLastCalledWith(false)
})

it("preserves the page behind overlapping controls and ignores a stale capture after layout changes", async () => {
  const { call, window } = setup()
  call("create", { tabId: "a", url: "https://example.com" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing page")
  const viewport = {
    tabId: "a",
    visible: true,
    x: 500,
    y: 50,
    width: 500,
    height: 700,
  }
  await call("viewport", viewport)
  expect(view.setVisible).toHaveBeenLastCalledWith(true)
  expect(await call("viewport", { ...viewport, occluded: true })).toBe(
    "data:image/png;base64,cGFnZQ==",
  )
  expect(view.setVisible).toHaveBeenLastCalledWith(false)
  expect(
    await call("viewport", { ...viewport, width: 450, occluded: true }),
  ).toBe("data:image/png;base64,cGFnZQ==")
  expect(view.webContents.capturePage).toHaveBeenCalledOnce()
  await call("viewport", viewport)
  expect(view.setVisible).toHaveBeenLastCalledWith(true)
  let complete!: (image: { toDataURL(): string }) => void
  view.webContents.capturePage.mockReturnValueOnce(
    new Promise((resolve) => {
      complete = resolve
    }),
  )
  const capture = call("viewport", { ...viewport, occluded: true })
  await call("viewport", viewport)
  complete({ toDataURL: () => "old" })
  expect(await capture).toBeUndefined()
  expect(view.setVisible).toHaveBeenLastCalledWith(true)
  view.webContents.isFocused.mockReturnValue(true)
  await call("viewport", { ...viewport, visible: false })
  expect(window.webContents.focus).toHaveBeenCalledOnce()
})

it("validates initial addresses before creating a page and supports local development addresses", () => {
  const { call } = setup()
  expect(() =>
    call("create", { tabId: "a", url: "https://user:password@example.com" }),
  ).toThrow("passwords")
  expect(electron.views).toHaveLength(0)
  call("create", { tabId: "a", url: "localhost:3000/settings" })
  expect(electron.views[0]?.webContents.getURL()).toBe(
    "http://localhost:3000/settings",
  )
  for (const [url, expected] of [
    ["127.0.0.1:4146", "http://127.0.0.1:4146/"],
    ["[::1]:3000", "http://[::1]:3000/"],
    ["example.com:8443/path", "https://example.com:8443/path"],
    ["https://localhost:3000", "https://localhost:3000/"],
    ["127.example.com", "https://127.example.com/"],
  ]) {
    call("navigate", { tabId: "a", url })
    expect(electron.views[0]?.webContents.getURL()).toBe(expected)
  }
})

it("yields to renderer controls after a capture failure and restores the live page when the popup closes", async () => {
  const { call } = setup()
  call("create", { tabId: "a", url: "https://example.com" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing page")
  const viewport = {
    tabId: "a",
    visible: true,
    x: 500,
    y: 50,
    width: 500,
    height: 700,
  }
  await call("viewport", viewport)
  view.webContents.capturePage.mockRejectedValueOnce(
    new Error("UnknownVizError"),
  )
  await expect(
    call("viewport", { ...viewport, occluded: true }),
  ).rejects.toThrow("UnknownVizError")
  expect(view.setVisible).toHaveBeenLastCalledWith(false)
  await call("viewport", viewport)
  expect(view.setVisible).toHaveBeenLastCalledWith(true)
})

it("keeps native menus closed until the trusted GUI supplies their labels", () => {
  const { call, event } = setup()
  call("create", { tabId: "a", url: "https://example.com" })
  const page = electron.views[0]?.webContents
  if (!page) throw new Error("Missing page")
  expect(() =>
    call("set-context-menu-labels", englishMenuLabels, {
      ...event,
      senderFrame: {},
    }),
  ).toThrow("untrusted")
  for (const selectionText of ["Selected passage", ""]) {
    page.emit("context-menu", {}, { selectionText })
    expect(electron.menu).toBeUndefined()
  }
})

it.each([
  { language: "Chinese", startup: englishMenuLabels, next: chineseMenuLabels },
  { language: "English", startup: chineseMenuLabels, next: englishMenuLabels },
])("switches selection and navigation menus to $language on an open tab", ({
  startup,
  next,
}) => {
  const { call } = setup(startup)
  call("create", { tabId: "a", url: "https://example.com" })
  const page = electron.views[0]?.webContents
  if (!page) throw new Error("Missing page")
  const openMenu = (selectionText: string) => {
    page.emit("context-menu", {}, { selectionText })
    return electron.menu?.map(({ label }) => label).filter(Boolean)
  }
  expect(openMenu("")).toEqual([startup.back, startup.forward, startup.reload])
  call("set-context-menu-labels", next)
  const selected = "  Selected passage\n"
  expect(openMenu(selected)).toEqual([next.add, next.chat, next.copy])
  electron.menu?.find(({ label }) => label === next.copy)?.click?.()
  expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(selected)
  expect(openMenu("")).toEqual([next.back, next.forward, next.reload])
  electron.menu?.find(({ label }) => label === next.reload)?.click?.()
  expect(page.reload).toHaveBeenCalledOnce()
})

it("ignores late page events and menu actions after a tab closes", () => {
  const { call, sent } = setup(englishMenuLabels)
  call("create", { tabId: "a", url: "https://example.com" })
  const old = electron.views[0]
  if (!old) throw new Error("Missing page")
  old.webContents.emit(
    "context-menu",
    {},
    { selectionText: "Old selection", frameURL: "https://example.com" },
  )
  const click = electron.menu?.find(
    (entry) => entry.label === "Add to conversation",
  )?.click
  if (!click) throw new Error("Missing selection menu action")
  click()
  expect(sent).toHaveBeenCalledWith(
    "yakitori:browser-selection",
    expect.objectContaining({ text: "Old selection" }),
  )
  call("close", { tabId: "a" })
  call("create", { tabId: "a", url: "https://new.example.com" })
  sent.mockClear()
  old.webContents.emit("page-title-updated")
  click()
  expect(sent).not.toHaveBeenCalled()
})

it("retires tabs on renderer navigation while preserving the window's menu language", () => {
  const { call, window } = setup(chineseMenuLabels)
  call("create", { tabId: "a", url: "https://example.com" })
  window.webContents.emit(
    "did-start-navigation",
    {},
    "http://localhost:5173",
    false,
    true,
  )
  expect(electron.views[0]?.setVisible).toHaveBeenLastCalledWith(false)
  expect(electron.views[0]?.webContents.close).toHaveBeenCalledWith({
    waitForBeforeUnload: false,
  })
  expect(() =>
    call("navigate", { tabId: "a", url: "https://example.com" }),
  ).toThrow("closed")
  // Navigation can be vetoed after it starts, leaving the existing GUI mounted.
  call("create", { tabId: "b", url: "https://example.com" })
  electron.views
    .at(-1)
    ?.webContents.emit("context-menu", {}, { selectionText: "text" })
  expect(electron.menu).toContainEqual(
    expect.objectContaining({ label: "复制" }),
  )
})

it("forwards only recognized workspace shortcuts from a remote page", () => {
  let developerTools = true
  const { call, sent } = setup(undefined, () => developerTools)
  call("create", { tabId: "a", url: "https://example.com" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing page")
  const event = { preventDefault: vi.fn() }
  const input = {
    type: "keyDown",
    meta: true,
    control: false,
    shift: false,
    alt: false,
    isComposing: false,
    isAutoRepeat: false,
  }
  for (const [key, modifiers, action] of [
    ["t", {}, "new-browser"],
    ["p", {}, "open-files"],
    ["s", { alt: true }, "new-side-chat"],
    ["b", { shift: true }, "toggle-workspace"],
    ["k", {}, "search-sessions"],
  ] as const) {
    view.webContents.emit("before-input-event", event, {
      ...input,
      ...modifiers,
      key,
    })
    expect(sent).toHaveBeenLastCalledWith("yakitori:browser-shortcut", action)
  }
  sent.mockClear()
  event.preventDefault.mockClear()
  developerTools = false
  view.webContents.emit("before-input-event", event, { ...input, key: "p" })
  view.webContents.emit("before-input-event", event, { ...input, key: "x" })
  view.webContents.emit("before-input-event", event, {
    ...input,
    key: "t",
    meta: false,
  })
  expect(sent).not.toHaveBeenCalled()
  expect(event.preventDefault).not.toHaveBeenCalled()
})

it("captures selection provenance before navigation and sends it only on a user menu action", () => {
  const { call, sent } = setup(englishMenuLabels)
  call("create", { tabId: "a", url: "https://example.com" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing native view")
  view.webContents.emit(
    "context-menu",
    {},
    {
      selectionText: "Selected passage",
      frameURL: "https://example.com/frame",
    },
  )
  expect(sent).not.toHaveBeenCalledWith(
    "yakitori:browser-selection",
    expect.anything(),
  )
  view.webContents.url = "https://changed.example/"
  electron.menu?.find((entry) => entry.label === "Ask in side chat")?.click?.()
  expect(sent).toHaveBeenCalledWith("yakitori:browser-selection", {
    tabId: "a",
    action: "chat",
    text: "Selected passage",
    url: "https://example.com/frame",
    title: "Example",
  })
})

it("destroys native pages when tabs close and removes IPC when the window closes", () => {
  const { call, window } = setup()
  call("create", { tabId: "a" })
  call("create", { tabId: "b" })
  call("close", { tabId: "a" })
  expect(electron.views[0]?.webContents.close).toHaveBeenCalledWith({
    waitForBeforeUnload: false,
  })
  expect(() =>
    call("navigate", { tabId: "a", url: "https://example.com" }),
  ).toThrow("closed")
  window.emit("closed")
  expect(electron.views[1]?.webContents.close).toHaveBeenCalledWith({
    waitForBeforeUnload: false,
  })
  expect(electron.handlers.size).toBe(0)
})

it("does not publish or cache a capture from a superseded page navigation", async () => {
  const { call } = setup()
  call("create", { tabId: "a", url: "https://first.example" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing page")
  const viewport = {
    tabId: "a",
    visible: true,
    occluded: true,
    x: 500,
    y: 50,
    width: 500,
    height: 700,
  }
  let complete!: (image: { toDataURL(): string }) => void
  view.webContents.capturePage.mockReturnValueOnce(
    new Promise((resolve) => {
      complete = resolve
    }),
  )
  const capture = call("viewport", viewport)
  call("navigate", { tabId: "a", url: "https://second.example" })
  complete({ toDataURL: () => "first-page" })
  expect(await capture).toBeUndefined()
  expect(await call("viewport", viewport)).toBe(
    "data:image/png;base64,cGFnZQ==",
  )
  expect(view.webContents.capturePage).toHaveBeenCalledTimes(2)
})

it("requires an exact browser source URL and the existing HTTP(S) destination policy", () => {
  const valid = {
    action: "navigate",
    target: {
      tabId: "owned",
      webContentsId: 17,
      instanceId: "browser_target_00000000-0000-4000-8000-000000000001",
    },
    fromUrl: "",
    url: "https://destination.test",
  }
  expect(parseBrowserNavigationRequest(valid)).toMatchObject({
    url: "https://destination.test/",
  })
  for (const input of [
    { ...valid, url: "file:///private" },
    { ...valid, url: "javascript:alert(1)" },
    { ...valid, url: "https://name:secret@example.test" },
    { ...valid, url: "destination.test" },
    { ...valid, method: "Page.navigate" },
    { ...valid, fromUrl: 42 },
  ])
    expect(() => parseBrowserNavigationRequest(input)).toThrow()
})

it("refuses an approved close after a same-URL reload and ignores subframe history changes", async () => {
  const { call, browser } = setup()
  const url = "https://owned.test/"
  call("create", { tabId: "owned", url })
  const contents = electron.views[0]?.webContents
  if (!contents) throw new Error("Missing view")
  const receipt = await browser.request({ action: "target", tabId: "owned" })
  expect(receipt.documentRevision).toBe(0)
  const target = { ...(receipt.target as BrowserTarget), documentRevision: 0 }
  contents.emit("did-navigate-in-page", {}, url, false)
  await browser.request({ action: "stop", target, fromUrl: url })
  expect(contents.stop).toHaveBeenCalledOnce()
  contents.emit("did-navigate", {}, url)
  await expect(
    browser.request({ action: "close", target, fromUrl: url }),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
  expect(contents.close).not.toHaveBeenCalled()
  expect(
    (await browser.request({ action: "target", tabId: "owned" }))
      .documentRevision,
  ).toBe(1)
})

it("refuses a pending display claim when the main frame changes route and returns to the approved URL", async () => {
  const { call, browser, sent } = setup()
  const url = "https://owned.test/"
  call("create", { tabId: "owned", url })
  const contents = electron.views[0]?.webContents
  if (!contents) throw new Error("Missing view")
  const receipt = await browser.request({ action: "target", tabId: "owned" })
  const target = { ...(receipt.target as BrowserTarget), documentRevision: 0 }
  const pending = browser.request({ action: "show", target, fromUrl: url })
  const request = sent.mock.calls.find(
    ([channel]) => channel === "yakitori:browser-show-request",
  )?.[1]
  if (!request) throw new Error("Missing display claim")
  contents.emit("did-navigate-in-page", {}, `${url}#other`, true)
  contents.emit("did-navigate-in-page", {}, url, true)
  expect(call("show-claim", { requestId: request.requestId })).toBe(false)
  await expect(pending).rejects.toMatchObject({
    code: "browser_target_changed",
  })
})

it("navigates a blank owned tab without requiring an attached debugger", async () => {
  const { call, browser } = setup()
  call("create", { tabId: "blank" })
  const listed = await browser.request({ action: "list" })
  const target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  if (!target) throw new Error("Missing blank target")
  const contents = electron.views[0]?.webContents
  if (!contents) throw new Error("Missing blank contents")
  contents.loadURL = vi.fn(async () => {
    contents.url = "https://redirected.test/"
  })
  await expect(
    browser.request({
      action: "navigate",
      target,
      fromUrl: "wrong",
      url: "https://destination.test/",
    }),
  ).rejects.toMatchObject({ code: "browser_target_changed" })
  expect(contents.loadURL).not.toHaveBeenCalled()
  expect(
    await browser.request({
      action: "navigate",
      target,
      fromUrl: "",
      url: "https://destination.test/",
    }),
  ).toEqual({ target, url: "https://redirected.test/", loaded: true })
  expect(contents.loadURL).toHaveBeenCalledTimes(1)
})

it.each([
  "redirect",
  "missing commit",
  "second commit",
])("renews a pinned navigation only on one confirmed main document (%s)", async (scenario) => {
  const { call, browser } = setup()
  call("create", { tabId: "blank" })
  const receipt = await browser.request({ action: "target", tabId: "blank" })
  const target = receipt.target as BrowserTarget
  const contents = electron.views[0]?.webContents
  if (!contents) throw new Error("Missing blank contents")
  const redirected = "https://redirected.test/"
  contents.loadURL = async () => {
    contents.emit("will-redirect", {}, redirected, false, true)
    contents.url = redirected
    if (scenario !== "missing commit")
      contents.emit("did-navigate", {}, redirected)
    if (scenario === "second commit")
      contents.emit("did-navigate", {}, redirected)
  }
  const result = await browser.request({
    action: "navigate",
    target: { ...target, documentRevision: 0 },
    fromUrl: "",
    url: "https://destination.test/",
  })
  expect(result).toEqual({
    target:
      scenario === "redirect" ? { ...target, documentRevision: 1 } : target,
    url: redirected,
    loaded: true,
  })
})

it("cancels only its own load and waits for Electron to acknowledge cancellation", async () => {
  const { call, browser, controller } = setup()
  call("create", { tabId: "blank" })
  const listed = await browser.request({ action: "list" }),
    target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  const contents = electron.views[0]?.webContents
  if (!target || !contents) throw new Error("Missing blank target")
  const started = Promise.withResolvers<void>(),
    load = Promise.withResolvers<void>(),
    cancellation = new AbortController()
  contents.loadURL = vi.fn(async (url) => {
    contents.url = url
    started.resolve()
    await load.promise
  })
  let completed = false
  const pending = controller
    .request(
      {
        action: "navigate",
        target,
        fromUrl: "",
        url: "https://destination.test/",
      },
      { sessionId: "session_owned", turnId: "turn_owned" },
      cancellation.signal,
    )
    .finally(() => {
      completed = true
    })
  await started.promise
  await expect(
    browser.request({
      action: "navigate",
      target,
      fromUrl: "https://destination.test/",
      url: "https://duplicate.test/",
    }),
  ).rejects.toMatchObject({ code: "browser_busy" })
  cancellation.abort()
  expect(contents.stop).toHaveBeenCalledTimes(1)
  expect(completed).toBe(false)
  load.reject(Object.assign(new Error("ERR_ABORTED"), { errno: -3 }))
  await expect(pending).rejects.toMatchObject({
    code: "browser_navigation_unconfirmed",
  })
  expect(contents.loadURL).toHaveBeenCalledTimes(1)
})

it.each([
  "navigate",
  "reload",
])("does not stop a user navigation that superseded an agent load (action=%s)", async (action) => {
  const { call, browser, controller } = setup()
  call("create", { tabId: "blank" })
  const listed = await browser.request({ action: "list" }),
    target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  const contents = electron.views[0]?.webContents
  if (!target || !contents) throw new Error("Missing blank target")
  const started = Promise.withResolvers<void>(),
    load = Promise.withResolvers<void>(),
    cancellation = new AbortController()
  contents.loadURL = vi.fn(async (url) => {
    contents.url = url
    if (url === "https://destination.test/") {
      started.resolve()
      await load.promise
    }
  })
  const pending = controller.request(
    {
      action: "navigate",
      target,
      fromUrl: "",
      url: "https://destination.test/",
    },
    { sessionId: "session_owned", turnId: "turn_owned" },
    cancellation.signal,
  )
  await started.promise
  if (action === "navigate")
    call("navigate", { tabId: "blank", url: "https://user.test/" })
  else call("action", { tabId: "blank", action: "reload" })
  cancellation.abort()
  expect(contents.stop).not.toHaveBeenCalled()
  load.reject(Object.assign(new Error("ERR_ABORTED"), { errno: -3 }))
  await expect(pending).rejects.toMatchObject({
    code: "browser_navigation_unconfirmed",
  })
  expect(contents.getURL()).toBe(
    action === "navigate" ? "https://user.test/" : "https://destination.test/",
  )
  expect(contents.loadURL).toHaveBeenCalledTimes(action === "navigate" ? 2 : 1)
})

it("retains logical page geometry when an unmounted browser panel sends an empty hidden viewport", async () => {
  const { call } = setup()
  call("create", { tabId: "background", url: "https://example.test" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing background view")
  expect(view.setBounds).toHaveBeenLastCalledWith({
    x: 0,
    y: 0,
    width: 1000,
    height: 800,
  })
  await call("viewport", {
    tabId: "background",
    visible: true,
    x: 500,
    y: 50,
    width: 450,
    height: 700,
  })
  await call("viewport", {
    tabId: "background",
    visible: false,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  })
  expect(view.setBounds).toHaveBeenLastCalledWith({
    x: 500,
    y: 50,
    width: 450,
    height: 700,
  })
  expect(view.setVisible).toHaveBeenLastCalledWith(false)
})

function attachButtonPage(
  view: (typeof electron.views)[number],
  onClick?: () => void,
) {
  const events = new EventEmitter()
  let attached = false
  Object.assign(view.webContents, {
    isDevToolsOpened: () => false,
    debugger: {
      on: events.on.bind(events),
      off: events.off.bind(events),
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
        events.emit("detach")
      },
      async sendCommand(method: string, params: Record<string, unknown> = {}) {
        if (method === "Page.enable" || method === "Network.enable") return {}
        if (method === "Page.createIsolatedWorld")
          return { executionContextId: 1 }
        if (method === "Runtime.evaluate") return { result: { value: 1 } }
        if (
          method === "Emulation.setFocusEmulationEnabled" ||
          method === "Runtime.releaseObjectGroup"
        )
          return {}
        if (method === "Page.getLayoutMetrics")
          return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mouseReleased") onClick?.()
          return {}
        }
        if (method === "Page.getFrameTree")
          return {
            frameTree: {
              frame: {
                id: "main",
                loaderId: "owned",
                url: "https://owned.test/",
              },
            },
          }
        if (method === "Accessibility.getFullAXTree")
          return {
            nodes: [
              {
                nodeId: "action",
                backendDOMNodeId: 12,
                role: { value: "button" },
                name: { value: "Click" },
              },
            ],
          }
        throw new Error(`Unexpected command ${method}`)
      },
    },
  })
  return () => attached
}

it.each([
  "link",
  "hash",
  "workspace",
  "older load",
])("only grants the next write to the navigation observed from a click (%s)", async (scenario) => {
  const { call, browser } = setup()
  call("create", { tabId: "owned", url: "https://owned.test/" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing view")
  const contents = view.webContents
  const url =
    scenario === "hash" ? "https://owned.test/#next" : "https://next.test/"
  attachButtonPage(view, () => {
    if (scenario === "workspace") call("navigate", { tabId: "owned", url })
    if (scenario === "link") contents.emit("will-navigate", {}, url)
    contents.url = url
    if (scenario === "hash")
      contents.emit("did-navigate-in-page", {}, url, true)
    else contents.emit("did-navigate", {}, url)
  })
  const receipt = await browser.request({ action: "target", tabId: "owned" })
  const target = receipt.target as BrowserTarget
  await browser.request({ action: "observe", target })
  const clicked = await browser.request({
    action: "click",
    target: { ...target, documentRevision: 0 },
    x: 50,
    y: 50,
  })
  expect(clicked).toMatchObject({ delivered: true, effect: "navigated" })
  expect(clicked.target).toEqual(
    scenario === "link" || scenario === "hash"
      ? { ...target, documentRevision: 1 }
      : target,
  )
  await browser.finishTurn({ sessionId: "session_owned", turnId: "turn_owned" })
})

it("reports newly observed child tabs on click and retains opener identity for delayed popups", async () => {
  const { call, browser } = setup()
  call("create", { tabId: "owned", url: "https://owned.test/" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing owned view")
  const open = view.webContents.setWindowOpenHandler.mock
    .calls[0]?.[0] as (input: { url: string }) => {
    createWindow(options: object): void
  }
  const popup = () => open({ url: "https://child.test/" }).createWindow({})
  attachButtonPage(view, popup)
  const { target } = (await browser.request({
    action: "target",
    tabId: "owned",
  })) as { target: BrowserTarget }
  await browser.request({ action: "observe", target })
  popup()
  const clicked = await browser.request({
    action: "click",
    target,
    x: 50,
    y: 50,
  })
  popup()
  const { tabs } = (await browser.request({ action: "list" })) as {
    tabs: { target: BrowserTarget; openerTabId?: string }[]
  }
  expect(tabs.slice(1).map((tab) => tab.openerTabId)).toEqual([
    "owned",
    "owned",
    "owned",
  ])
  expect(clicked.openedTabs).toEqual([
    { tabId: tabs[2]?.target.tabId, openerTabId: "owned" },
  ])
  await browser.finishTurn({ sessionId: "session_owned", turnId: "turn_owned" })
})

it("isolates host menus and workspace shortcuts during agent ownership and restores them after cleanup", async () => {
  const { call, browser, controller, sent } = setup(englishMenuLabels)
  call("create", { tabId: "owned", url: "https://owned.test/" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing owned view")
  const attached = attachButtonPage(view)
  const listed = await browser.request({ action: "list" })
  const target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  if (!target) throw new Error("Missing owned target")
  const observation = await browser.request({ action: "observe", target })
  const token = (observation.nodes as { ref: string }[])[0]?.ref
  if (!token) throw new Error("Missing observation ref")
  const shortcut = {
    type: "keyDown",
    key: "t",
    meta: true,
    control: false,
    shift: false,
    alt: false,
    isComposing: false,
    isAutoRepeat: false,
  }
  // Idle debug connections carry refs but leave read-only views interactive.
  expect(view.webContents.setIgnoreMenuShortcuts).not.toHaveBeenCalledWith(true)
  const otherOwner = { sessionId: "session_other", turnId: "turn_other" }
  await controller.request({ action: "observe", target }, otherOwner)
  await expect(
    controller.request(
      { action: "file_target", target, reference: token },
      otherOwner,
    ),
  ).rejects.toMatchObject({ code: "browser_reference_stale" })
  await browser.request({ action: "observe", target })
  await controller.finishTurn(otherOwner)
  expect(attached()).toBe(true)
  await browser.request({
    action: "stop",
    target,
    fromUrl: "https://owned.test/",
  })
  await expect(
    controller.request({ action: "observe", target }, otherOwner),
  ).rejects.toMatchObject({ code: "browser_busy" })
  sent.mockClear()
  view.webContents.emit(
    "before-input-event",
    { preventDefault: vi.fn() },
    shortcut,
  )
  expect(sent).not.toHaveBeenCalled()
  expect(view.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(true)
  view.webContents.emit("context-menu", {}, { selectionText: "" })
  expect(electron.menu).toBeUndefined()
  await controller.finishTurn({
    sessionId: "session_owned",
    turnId: "turn_owned",
  })
  expect(view.webContents.setIgnoreMenuShortcuts).toHaveBeenLastCalledWith(
    false,
  )
  view.webContents.emit(
    "before-input-event",
    { preventDefault: vi.fn() },
    shortcut,
  )
  expect(sent).toHaveBeenLastCalledWith(
    "yakitori:browser-shortcut",
    "new-browser",
  )
  view.webContents.emit("context-menu", {}, { selectionText: "" })
  expect(electron.menu).toEqual(
    expect.arrayContaining([expect.objectContaining({ label: "Back" })]),
  )
})

it.each([
  "show",
  "cancel",
  "timeout",
])("waits for explicit directory-page visibility before exposing paths (completion: %s)", async (completion) => {
  const { call, browser, controller } = setup()
  call("create", { tabId: "owned", url: "https://owned.test/" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing owned view")
  const events = new EventEmitter(),
    inspected = Promise.withResolvers<void>(),
    cancellation = new AbortController()
  let attached = false
  const selections: unknown[] = []
  Object.assign(view.webContents, {
    isDevToolsOpened: () => false,
    debugger: {
      on: events.on.bind(events),
      off: events.off.bind(events),
      isAttached: () => attached,
      attach: () => {
        attached = true
      },
      detach: () => {
        attached = false
        events.emit("detach")
      },
      async sendCommand(method: string, params: Record<string, unknown> = {}) {
        if (method === "Page.enable" || method === "Network.enable") return {}
        if (method === "Page.getFrameTree")
          return {
            frameTree: {
              frame: {
                id: "main",
                loaderId: "owned",
                url: "https://owned.test/",
              },
            },
          }
        if (method === "Accessibility.getFullAXTree")
          return {
            nodes: [
              {
                nodeId: "folder",
                backendDOMNodeId: 31,
                role: { value: "button" },
                name: { value: "Folder" },
              },
            ],
          }
        if (method === "Page.createIsolatedWorld")
          return { executionContextId: 71 }
        if (method === "DOM.resolveNode")
          return { object: { objectId: "folder" } }
        if (method === "Runtime.releaseObjectGroup") return {}
        if (method === "DOM.setFileInputFiles") {
          selections.push(params.files)
          return {}
        }
        if (method === "Runtime.callFunctionOn") {
          if (params.returnByValue === false)
            return { result: { objectId: "completion" } }
          if (params.awaitPromise === true)
            return { result: { value: "change" } }
          const args = params.arguments as { value: boolean }[]
          if (!args[0]?.value) {
            inspected.resolve()
            return {
              result: { value: { ok: true, multiple: false, directory: true } },
            }
          }
          return {
            result: {
              value: {
                ok: true,
                files: [
                  {
                    name: "file.txt",
                    relativePath: "folder/file.txt",
                    size: 5,
                    lastModified: 1000,
                  },
                ],
              },
            },
          }
        }
        throw new Error(`Unexpected directory command ${method}`)
      },
    },
  })
  const listed = await browser.request({ action: "list" })
  const target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  if (!target) throw new Error("Missing owned target")
  const observed = await browser.request({ action: "observe", target })
  const reference = (observed.nodes as { ref: string }[])[0]?.ref
  if (!reference) throw new Error("Missing directory reference")
  if (completion === "timeout") vi.useFakeTimers({ toFake: ["performance"] })
  const pending = browser.request(
    {
      action: "upload_directory",
      target,
      reference,
      fromUrl: "https://owned.test/",
      directory: "/folder",
      files: [
        {
          name: "file.txt",
          size: 5,
          lastModified: 1000,
          relativePath: "folder/file.txt",
        },
      ],
    },
    cancellation.signal,
  )
  void pending.catch(() => {})
  try {
    await inspected.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(selections).toEqual([])
    expect(view.getVisible()).toBe(false)
    if (completion === "show") {
      await call("viewport", {
        tabId: "owned",
        visible: true,
        x: 20,
        y: 30,
        width: 600,
        height: 400,
      })
      expect(await pending).toMatchObject({
        delivered: true,
        filesVerified: true,
      })
      expect(selections).toEqual([["/folder"]])
    } else if (completion === "cancel") {
      cancellation.abort()
      await expect(pending).rejects.toMatchObject({ name: "AbortError" })
      expect(selections).toEqual([])
    } else {
      vi.advanceTimersByTime(5001)
      await expect(pending).rejects.toMatchObject({
        code: "browser_requires_visibility",
      })
      expect(selections).toEqual([])
    }
  } finally {
    vi.useRealTimers()
    cancellation.abort()
    await pending.catch(() => {})
    await controller.finishTurn({
      sessionId: "session_owned",
      turnId: "turn_owned",
    })
  }
})

it.each([
  "closed-tab collection",
  "independent input cleanup",
  "target switch",
] as const)("preserves download ownership during %s", async (scenario) => {
  const { call, browser } = setup()
  call("create", { tabId: "download", url: "https://owned.test/" })
  const view = electron.views[0]
  if (!view) throw new Error("Missing download source")
  const cancelRequested = Promise.withResolvers<void>()
  const createDebugger = () => {
    const events = new EventEmitter()
    let attached = false
    return {
      get attached() {
        return attached
      },
      native: {
        on: events.on.bind(events),
        off: events.off.bind(events),
        isAttached: () => attached,
        attach: () => {
          attached = true
        },
        detach: () => {
          attached = false
          events.emit("detach")
        },
        async sendCommand(method: string) {
          if (method === "Page.enable" || method === "Network.enable") return {}
          if (method === "Page.getFrameTree")
            return {
              frameTree: {
                frame: {
                  id: "main",
                  loaderId: "original",
                  url: "https://owned.test/",
                },
              },
            }
          if (method === "Accessibility.getFullAXTree") return { nodes: [] }
          throw new Error(`Unexpected download setup command ${method}`)
        },
      },
    }
  }
  const debug = createDebugger(),
    itemEvents = new EventEmitter()
  let destroyed = false,
    path: string | undefined
  Object.assign(view.webContents, {
    isDestroyed: () => destroyed,
    isDevToolsOpened: () => false,
    close: () => {
      destroyed = true
      view.webContents.emit("destroyed")
    },
    debugger: debug.native,
  })
  const target = (
    (await browser.request({ action: "list" })).tabs as {
      target: BrowserTarget
    }[]
  )[0]?.target
  if (!target) throw new Error("Missing download target")
  try {
    await browser.request({ action: "observe", target })
    const armed = await browser.request({
      action: "download_arm",
      target,
      fromUrl: "https://owned.test/",
    })
    if (typeof armed.downloadId !== "string")
      throw new Error("Missing download ID")
    if (scenario === "target switch") {
      call("create", { tabId: "other", url: "https://owned.test/" })
      const other = electron.views[1]
      if (!other) throw new Error("Missing second target")
      Object.assign(other.webContents, {
        isDevToolsOpened: () => false,
        debugger: createDebugger().native,
      })
      const second = (
        (await browser.request({ action: "list" })).tabs as {
          target: BrowserTarget
        }[]
      ).find((row) => row.target.tabId === "other")?.target
      if (!second) throw new Error("Missing listed second target")
      await browser.request({ action: "observe", target: second })
      expect(debug.attached).toBe(true)
    }
    const listener: unknown = electron.profile.on.mock.calls.at(-1)?.[1]
    if (typeof listener !== "function")
      throw new Error("Missing native download listener")
    const native = Object.assign(itemEvents, {
      getURLChain: () => ["https://owned.test/file"],
      getReceivedBytes: () => 5,
      getTotalBytes: () => 5,
      getFilename: () => "file.txt",
      getMimeType: () => "text/plain",
      setSavePath: (value: string) => {
        path = value
      },
      cancel: () => {
        cancelRequested.resolve()
      },
    })
    listener(
      {
        preventDefault: () => {
          throw new Error("Owned download was refused")
        },
      },
      native,
      view.webContents,
    )
    if (!path) throw new Error("Native download lacks its owned save path")
    await writeFile(path, "owned")
    if (scenario === "independent input cleanup") {
      let settled = false
      const finishing = browser
        .finishTurn({ sessionId: "session_owned", turnId: "turn_owned" })
        .then(() => {
          settled = true
        })
      await cancelRequested.promise
      await vi.waitFor(() => expect(debug.attached).toBe(false))
      expect(settled).toBe(false)
      itemEvents.emit("done", {}, "cancelled")
      await finishing
      await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" })
      return
    }
    itemEvents.emit("done", {}, "completed")
    if (scenario === "closed-tab collection") {
      call("close", { tabId: "download" })
      expect((await browser.request({ action: "list" })).tabs).toEqual([])
    }
    expect(
      await browser.request({
        action: "download_collect",
        target,
        downloadId: armed.downloadId,
      }),
    ).toMatchObject({ state: "completed", path, size: 5 })
    await browser.request({
      action: "download_release",
      target,
      downloadId: armed.downloadId,
    })
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    itemEvents.emit("done", {}, "cancelled")
    await browser.closeSession("session_owned")
  }
})

it("waits for did-stop-loading when loadURL resolves while main frame is still loading", async () => {
  const { call, browser } = setup()
  call("create", { tabId: "blank" })
  const listed = await browser.request({ action: "list" })
  const target = (listed.tabs as { target: BrowserTarget }[])[0]?.target
  if (!target) throw new Error("Missing blank target")
  const contents = electron.views[0]?.webContents
  if (!contents) throw new Error("Missing blank contents")

  let loading = false
  contents.isLoadingMainFrame = () => loading
  contents.loadURL = vi.fn(async (url: string) => {
    contents.url = url
    loading = true
  })

  let settled = false
  const navigating = browser
    .request({
      action: "navigate",
      target,
      fromUrl: "",
      url: "https://destination.test/",
    })
    .then((result) => {
      settled = true
      return result
    })

  await vi.waitFor(() => expect(contents.loadURL).toHaveBeenCalledTimes(1))
  await Promise.resolve()
  expect(settled).toBe(false)

  loading = false
  contents.emit("did-stop-loading")
  expect(await navigating).toEqual({
    target,
    url: "https://destination.test/",
    loaded: true,
  })
})
