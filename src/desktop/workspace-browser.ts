import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import {
  type BrowserWindow,
  type BrowserWindowConstructorOptions,
  clipboard,
  ipcMain,
  Menu,
  session,
  type WebContents,
  WebContentsView,
} from "electron"
import {
  BrowserControlError,
  browserMaxActiveRequests,
  browserRequestMutates,
  parseBrowserWaitPattern,
  type BrowserOwner,
  type BrowserTarget,
  type DesktopBrowser,
} from "../protocol/desktop-browser.ts"
import type { JsonObject } from "../protocol/events.ts"
import { BrowserDownloads } from "./browser-downloads.ts"
import { BrowserDocumentConnection } from "./browser-observation.ts"
import { BrowserTelemetry } from "./browser-telemetry.ts"
import { BrowserViewRequests } from "./browser-view-requests.ts"
import { requireTrustedSender } from "./resource-opener.ts"
import type {
  WorkspaceBrowserContextMenuLabels,
  WorkspaceBrowserSelection,
  WorkspaceBrowserShortcut,
  WorkspaceBrowserShowResult,
  WorkspaceBrowserState,
  WorkspaceBrowserViewport,
} from "../protocol/workspace-browser.ts"
import {
  isBrowserNavigation,
  normalizeBrowserUrl,
} from "../protocol/workspace-browser-url.ts"

type BrowserTab = {
  instanceId: string
  view: WebContentsView
  navigation: number
  pageNavigation?: number
  documentRevision: number
  commit?: { url: string; inPage: boolean }
  layout: number
  preview?: { navigation: number; dataUrl: string }
  requestedUrl?: string
  error?: string
  openerTabId?: string
  ownerSessionId?: string
  telemetry: BrowserTelemetry
}

export function registerWorkspaceBrowser(
  window: BrowserWindow,
  developerToolsEnabled: () => boolean = () => false,
): DesktopBrowser {
  const tabs = new Map<string, BrowserTab>()
  let contextMenuLabels: WorkspaceBrowserContextMenuLabels | undefined
  // Reads enter the workspace catalog only when a successful caller keeps them.
  const reading = new Map<string, { tab: BrowserTab; owner: BrowserOwner }>()
  const loads = new Set<string>()
  const viewRequests = new BrowserViewRequests(window)
  let showing = false
  let activeTabId: string | undefined
  type OwnedConnection = {
    owner: BrowserOwner
    targetId: string
    contents: WebContents
    connection: BrowserDocumentConnection
    busy: boolean
    exclusive: boolean
    closing?: Promise<void>
  }
  // An idle observer can reuse its debugger-bound refs until another turn needs the tab.
  const connections = new Map<string, OwnedConnection>()
  const isAgentOwned = (tab: BrowserTab) =>
    loads.has(tab.instanceId) ||
    [...connections.values()].some(
      (entry) => entry.targetId === tab.instanceId && entry.exclusive,
    )
  const closeConnection = (
    key: string,
    entry: OwnedConnection,
  ): Promise<void> => {
    entry.closing ??= entry.connection
      .close()
      .then(() => {
        if (connections.get(key) !== entry) return
        if (!entry.contents.isDestroyed())
          entry.contents.setIgnoreMenuShortcuts(false)
        connections.delete(key)
      })
      .finally(() => {
        delete entry.closing
      })
    return entry.closing
  }
  const sameOwner = (left: BrowserOwner, right: BrowserOwner) =>
    left.sessionId === right.sessionId && left.turnId === right.turnId
  const claimConnection = (
    tabId: string,
    tab: BrowserTab,
    owner: BrowserOwner,
    exclusive: boolean,
    options: { allowBlank?: boolean; waitForContent?: boolean } = {},
  ) => {
    const contents = tab.view.webContents
    const entry = {
      owner,
      targetId: tab.instanceId,
      contents,
      connection: new BrowserDocumentConnection(
        contents,
        (signal) => waitForView(tabId, tab, signal),
        { telemetry: tab.telemetry, ...options },
      ),
      busy: false,
      exclusive,
    }
    connections.set(tabId, entry)
    if (exclusive) contents.setIgnoreMenuShortcuts(true)
    return entry
  }
  const confirmCleanup = async (operations: Promise<unknown>[]) => {
    const results = await Promise.allSettled(operations)
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    )
    if (failures.length)
      throw new BrowserControlError(
        "browser_cleanup_failed",
        "Owned browser resource cleanup could not be confirmed.",
        { cause: new AggregateError(failures) },
      )
  }
  async function disposeRead(tab: BrowserTab) {
    const contents = tab.view.webContents
    if (contents.isDestroyed()) return
    const destroyed = Promise.withResolvers<void>()
    contents.once("destroyed", destroyed.resolve)
    // Report a stalled native close within the IPC cancellation grace period.
    // The owning turn keeps the view until Electron confirms its destruction.
    const timer = setTimeout(
      () => destroyed.reject(new Error("Read tab is still live.")),
      3_000,
    )
    try {
      contents.close({ waitForBeforeUnload: false })
      await destroyed.promise
    } finally {
      clearTimeout(timer)
      contents.off("destroyed", destroyed.resolve)
    }
  }
  const finishTurn = async (owner: BrowserOwner) => {
    const owned = [...connections].filter(([, entry]) =>
      sameOwner(entry.owner, owner),
    )
    for (const [, entry] of owned) entry.busy = true
    try {
      // A stalled network cancellation cannot delay releasable keys/buttons.
      // Downloads own their turn independently of the current debugger target.
      await confirmCleanup([
        Promise.resolve().then(() => viewRequests.finishTurn(owner)),
        ...owned.map(([key, entry]) => closeConnection(key, entry)),
        ...[...reading.values()]
          .filter((read) => sameOwner(read.owner, owner))
          .map((read) => disposeRead(read.tab)),
        downloads.finishTurn(owner),
      ])
    } finally {
      for (const [, entry] of owned) entry.busy = false
    }
  }

  async function waitForView(
    tabId: string,
    tab: BrowserTab,
    signal: AbortSignal,
  ): Promise<void> {
    // Approval overlays temporarily hide embedded pages. Give their
    // layout five seconds to settle without showing or focusing a tab.
    const deadline = performance.now() + 5000
    while (true) {
      signal.throwIfAborted()
      if (
        window.isDestroyed() ||
        tabs.get(tabId) !== tab ||
        tab.view.webContents.isDestroyed()
      )
        throw new BrowserControlError(
          "browser_target_changed",
          "The browser view target closed while waiting for its view.",
        )
      if (tab.view.getVisible() && window.isVisible() && !window.isMinimized())
        return
      if (performance.now() >= deadline)
        throw new BrowserControlError(
          "browser_requires_visibility",
          "Show this tab in Yakitori's workspace and restore its window before this browser interaction. No input was dispatched.",
        )
      await delay(25, undefined, { signal })
    }
  }

  // A dedicated profile never shares the trusted renderer's cookies or access.
  const profile = session.fromPartition("persist:yakitori-workspace-browser")
  profile.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false),
  )
  profile.setPermissionCheckHandler(() => false)
  const preventReadDownload = (
    event: Electron.Event,
    _item: Electron.DownloadItem,
    contents: WebContents,
  ) => {
    if (
      [...reading.values()].some(({ tab }) => tab.view.webContents === contents)
    )
      event.preventDefault()
  }
  profile.on("will-download", preventReadDownload)
  const downloads = new BrowserDownloads(profile)

  function state(tabId: string, tab: BrowserTab): WorkspaceBrowserState {
    const contents = tab.view.webContents
    return {
      tabId,
      url:
        tab.requestedUrl ??
        (contents.getURL() === "about:blank" ? "" : contents.getURL()),
      title: contents.getTitle(),
      loading: contents.isLoading(),
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      ...(tab.error === undefined ? {} : { error: tab.error }),
      ...(tab.openerTabId === undefined
        ? {}
        : { openerTabId: tab.openerTabId }),
      ...(tab.ownerSessionId === undefined
        ? {}
        : { ownerSessionId: tab.ownerSessionId }),
    }
  }
  function publish(tabId: string, tab: BrowserTab) {
    if (
      !window.isDestroyed() &&
      tabs.get(tabId) === tab &&
      !tab.view.webContents.isDestroyed()
    ) {
      window.webContents.send("yakitori:browser-state", state(tabId, tab))
    }
  }
  function navigate(tabId: string, tab: BrowserTab, input: string) {
    const url = normalizeBrowserUrl(input)
    const navigation = ++tab.navigation
    tab.requestedUrl = url
    delete tab.error
    void tab.view.webContents.loadURL(url).catch((error: unknown) => {
      if (
        tabs.get(tabId) !== tab ||
        tab.navigation !== navigation ||
        tab.view.webContents.isDestroyed()
      )
        return
      // A newer navigation routinely aborts the previous load.
      if (error instanceof Error && "errno" in error && error.errno === -3)
        return
      tab.error = error instanceof Error ? error.message : String(error)
      publish(tabId, tab)
    })
  }
  function create(
    tabId: string,
    url?: string,
    options: {
      popup?: { openerTabId: string; options: BrowserWindowConstructorOptions }
      ownerSessionId?: string
      read?: { owner: BrowserOwner; keep: boolean }
    } = {},
  ): BrowserTab {
    const { popup, ownerSessionId } = options
    if (reading.has(tabId))
      throw new BrowserControlError("browser_busy", "A read owns this tab ID.")
    const existing = tabs.get(tabId)
    if (existing) return existing
    const initialUrl = url ? normalizeBrowserUrl(url) : undefined
    const view = new WebContentsView({
      ...popup?.options,
      webPreferences: {
        ...popup?.options.webPreferences,
        session: profile,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        ...(options.read && !options.read.keep ? { disableDialogs: true } : {}),
      },
    })
    const tab: BrowserTab = {
      view,
      instanceId: `browser_target_${randomUUID()}`,
      navigation: 0,
      documentRevision: 0,
      layout: 0,
      telemetry: new BrowserTelemetry(view.webContents),
      ...(popup ? { openerTabId: popup.openerTabId } : {}),
      ...(ownerSessionId === undefined ? {} : { ownerSessionId }),
    }
    if (options.read) reading.set(tabId, { tab, owner: options.read.owner })
    else tabs.set(tabId, tab)
    view.setVisible(false)
    const initialBounds = window.getContentBounds()
    view.setBounds({
      x: 0,
      y: 0,
      width: Math.max(1, initialBounds.width),
      height: Math.max(1, initialBounds.height),
    })
    window.contentView.addChildView(view)
    const contents = view.webContents
    contents.on("before-input-event", (event, input) => {
      if (isAgentOwned(tab)) return
      if (
        input.type !== "keyDown" ||
        input.isComposing ||
        input.isAutoRepeat ||
        !(input.meta || input.control)
      )
        return
      const key = input.key.toLowerCase()
      const action: WorkspaceBrowserShortcut | undefined =
        key === "t" && !input.alt && !input.shift
          ? "new-browser"
          : key === "p" && !input.alt && !input.shift && developerToolsEnabled()
            ? "open-files"
            : key === "s" && input.alt && !input.shift
              ? "new-side-chat"
              : key === "b" && input.shift && !input.alt
                ? "toggle-workspace"
                : key === "k" && !input.alt && !input.shift
                  ? "search-sessions"
                  : undefined
      if (!action || tabs.get(tabId) !== tab || window.isDestroyed()) return
      event.preventDefault()
      window.webContents.send("yakitori:browser-shortcut", action)
    })
    contents.on("did-start-loading", () => publish(tabId, tab))
    contents.on("did-stop-loading", () => publish(tabId, tab))
    contents.on("page-title-updated", () => publish(tabId, tab))
    contents.on("did-navigate", (_event, url) => {
      tab.documentRevision++
      tab.commit = { url, inPage: false }
      delete tab.requestedUrl
      delete tab.error
      publish(tabId, tab)
    })
    contents.on("did-navigate-in-page", (_event, url, mainFrame) => {
      if (mainFrame) {
        tab.documentRevision++
        tab.commit = { url, inPage: true }
      }
      publish(tabId, tab)
    })
    contents.on("will-navigate", (event, target) => {
      if (!isBrowserNavigation(target)) {
        event.preventDefault()
        return
      }
      tab.pageNavigation = ++tab.navigation
      tab.requestedUrl = target
      delete tab.error
    })
    contents.on("will-redirect", (event, target) => {
      if (!isBrowserNavigation(target)) event.preventDefault()
    })
    contents.setWindowOpenHandler(({ url: target }) => {
      // Bound renderer allocations from untrusted pages, regardless of origin.
      if (
        reading.has(tabId) ||
        !isBrowserNavigation(target) ||
        tabs.size + reading.size >= 32
      )
        return { action: "deny" }
      return {
        action: "allow",
        createWindow(options) {
          const id = `popup_${randomUUID()}`
          const child = create(id, undefined, {
            popup: { openerTabId: tabId, options },
          })
          publish(id, child)
          return child.view.webContents
        },
      }
    })
    contents.once("destroyed", () => {
      if (reading.get(tabId)?.tab === tab || tabs.get(tabId) === tab) {
        const wasPublished = tabs.delete(tabId)
        reading.delete(tabId)
        if (activeTabId === tabId) activeTabId = undefined
        if (!window.isDestroyed()) window.contentView.removeChildView(tab.view)
        if (wasPublished) notifyClosed(tabId)
      }
    })
    contents.on(
      "did-fail-load",
      (_event, code, description, _url, mainFrame) => {
        if (!mainFrame || code === -3) return
        tab.error = description
        publish(tabId, tab)
      },
    )
    contents.on("render-process-gone", (_event, details) => {
      tab.error = `The page stopped (${details.reason}). Reload to try again.`
      publish(tabId, tab)
    })
    contents.on("context-menu", (_event, params) => {
      // Page contextmenu handlers still receive the trusted pointer event.
      // An agent-owned target must not open the host's native menu over the
      // user's desktop, even when its CDP acknowledgement arrives first.
      if (isAgentOwned(tab) || !contextMenuLabels) return
      // Electron supplies the actual selection, including selections in frames.
      // Capture its source now; navigation after opening the menu cannot retarget it.
      const source = {
        url: params.frameURL || contents.getURL(),
        title: contents.getTitle(),
      }
      const selected = params.selectionText
      // Bound chat excerpts so an accidental Select All cannot flood IPC.
      const text = selected.trim().slice(0, 32_000)
      const sendSelection = (action: WorkspaceBrowserSelection["action"]) => {
        if (window.isDestroyed() || tabs.get(tabId) !== tab) return
        window.webContents.send("yakitori:browser-selection", {
          tabId,
          text,
          ...source,
          action,
        } satisfies WorkspaceBrowserSelection)
      }
      Menu.buildFromTemplate(
        text
          ? [
              {
                label: contextMenuLabels.add,
                click: () => sendSelection("add"),
              },
              {
                label: contextMenuLabels.chat,
                click: () => sendSelection("chat"),
              },
              { type: "separator" },
              {
                label: contextMenuLabels.copy,
                click: () => clipboard.writeText(selected),
              },
            ]
          : [
              {
                label: contextMenuLabels.back,
                enabled: contents.navigationHistory.canGoBack(),
                click: () => {
                  if (tabs.get(tabId) === tab)
                    contents.navigationHistory.goBack()
                },
              },
              {
                label: contextMenuLabels.forward,
                enabled: contents.navigationHistory.canGoForward(),
                click: () => {
                  if (tabs.get(tabId) === tab)
                    contents.navigationHistory.goForward()
                },
              },
              {
                label: contextMenuLabels.reload,
                click: () => {
                  if (tabs.get(tabId) !== tab) return
                  delete tab.error
                  contents.reload()
                },
              },
            ],
      ).popup({ window })
    })
    if (initialUrl) navigate(tabId, tab, initialUrl)
    return tab
  }
  const handlers = {
    "set-context-menu-labels"(input: Record<string, unknown>) {
      function label(key: keyof WorkspaceBrowserContextMenuLabels): string {
        const value = input[key]
        if (typeof value !== "string" || !value.trim())
          throw new TypeError(`Invalid browser context menu label: ${key}.`)
        return value
      }
      contextMenuLabels = {
        add: label("add"),
        chat: label("chat"),
        copy: label("copy"),
        back: label("back"),
        forward: label("forward"),
        reload: label("reload"),
      }
    },
    "show-claim"(input: Record<string, unknown>) {
      if (
        Object.keys(input).length !== 1 ||
        typeof input.requestId !== "string" ||
        !/^browser_show_[a-f0-9-]{36}$/.test(input.requestId)
      )
        throw new TypeError("Invalid browser show claim.")
      return viewRequests.claim(input.requestId)
    },
    "show-complete"(input: Record<string, unknown>) {
      if (
        Object.keys(input).length !== 2 ||
        typeof input.requestId !== "string" ||
        !/^browser_show_[a-f0-9-]{36}$/.test(input.requestId) ||
        typeof input.result !== "string" ||
        !["applied", "refused", "failed"].includes(String(input.result))
      )
        throw new TypeError("Invalid browser show completion.")
      return viewRequests.complete(
        input.requestId,
        input.result as WorkspaceBrowserShowResult,
      )
    },
    create(input: Record<string, unknown>) {
      const tabId = requireTabId(input)
      if (input.url !== undefined && typeof input.url !== "string")
        throw new TypeError("Browser URL must be a string.")
      return state(tabId, create(tabId, input.url as string | undefined))
    },
    navigate(input: Record<string, unknown>) {
      const tabId = requireTabId(input)
      if (typeof input.url !== "string")
        throw new TypeError("Browser URL is required.")
      navigate(tabId, requireTab(tabId), input.url)
    },
    action(input: Record<string, unknown>) {
      const tabId = requireTabId(input)
      const tab = requireTab(tabId)
      const contents = tab.view.webContents
      switch (input.action) {
        case "back":
          if (contents.navigationHistory.canGoBack()) {
            tab.navigation++
            contents.navigationHistory.goBack()
          }
          break
        case "forward":
          if (contents.navigationHistory.canGoForward()) {
            tab.navigation++
            contents.navigationHistory.goForward()
          }
          break
        case "reload":
          tab.navigation++
          delete tab.error
          contents.reload()
          break
        case "stop":
          tab.navigation++
          contents.stop()
          break
        default:
          throw new TypeError("Unknown browser action.")
      }
    },
    async viewport(input: Record<string, unknown>) {
      const tabId = requireTabId(input)
      const tab = tabs.get(tabId)
      // A queued layout cleanup can arrive after close; it cannot revive a tab.
      if (!tab) return
      if (
        typeof input.visible !== "boolean" ||
        (input.occluded !== undefined && typeof input.occluded !== "boolean") ||
        !["x", "y", "width", "height"].every(
          (key) =>
            typeof input[key] === "number" && Number.isFinite(input[key]),
        )
      ) {
        throw new TypeError("Invalid browser viewport.")
      }
      const rect = input as WorkspaceBrowserViewport
      const layout = ++tab.layout
      const zoom = window.webContents.getZoomFactor()
      const bounds = window.getContentBounds()
      const x = Math.max(0, Math.min(bounds.width, Math.round(rect.x * zoom)))
      const y = Math.max(0, Math.min(bounds.height, Math.round(rect.y * zoom)))
      const width = Math.max(
        0,
        Math.min(bounds.width - x, Math.round(rect.width * zoom)),
      )
      const height = Math.max(
        0,
        Math.min(bounds.height - y, Math.round(rect.height * zoom)),
      )
      // Unmount cleanup hides the native surface; retain its last logical
      // viewport so background CDP input and captures do not collapse to 0x0.
      if (width > 0 && height > 0) tab.view.setBounds({ x, y, width, height })
      const visible =
        rect.visible &&
        width > 0 &&
        height > 0 &&
        !tab.error &&
        Boolean(state(tabId, tab).url)
      if (visible) {
        activeTabId = tabId
        for (const other of tabs.values()) {
          if (other !== tab) other.view.setVisible(false)
        }
      }
      if (visible && rect.occluded) {
        // Native pages sit above renderer overlays. Preserve the visible page
        // while its live view yields to a popup that actually overlaps it.
        // Layout changes under the same popup reuse its still image. The hidden
        // native view may no longer have a composited surface to capture.
        if (tab.preview?.navigation === tab.navigation)
          return tab.preview.dataUrl
        const navigation = tab.navigation
        try {
          const image = await tab.view.webContents.capturePage(undefined, {
            stayHidden: true,
            stayAwake: true,
          })
          if (
            tabs.get(tabId) !== tab ||
            tab.layout !== layout ||
            tab.navigation !== navigation
          )
            return
          const dataUrl = image.toDataURL()
          tab.preview = { navigation, dataUrl }
          return dataUrl
        } finally {
          if (tabs.get(tabId) === tab && tab.layout === layout)
            tab.view.setVisible(false)
        }
      }
      delete tab.preview
      if (!visible && tab.view.webContents.isFocused())
        window.webContents.focus()
      tab.view.setVisible(visible)
    },
    close(input: Record<string, unknown>) {
      const tabId = requireTabId(input)
      const tab = tabs.get(tabId)
      if (!tab) return
      closeTab(tabId, tab)
    },
  }
  function requireTab(tabId: string): BrowserTab {
    const tab = tabs.get(tabId)
    if (!tab) throw new Error("Browser tab is closed.")
    return tab
  }
  function closeTab(tabId: string, tab: BrowserTab) {
    tabs.delete(tabId)
    if (activeTabId === tabId) activeTabId = undefined
    tab.view.setVisible(false)
    if (tab.view.webContents.isFocused() && !window.isDestroyed())
      window.webContents.focus()
    window.contentView.removeChildView(tab.view)
    if (!tab.view.webContents.isDestroyed())
      tab.view.webContents.close({ waitForBeforeUnload: false })
    notifyClosed(tabId)
  }
  function notifyClosed(tabId: string) {
    if (!window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send("yakitori:browser-state", {
        tabId,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        closed: true,
      } satisfies WorkspaceBrowserState)
  }
  function closeWorkspaceTabs() {
    for (const [tabId, tab] of tabs) closeTab(tabId, tab)
    for (const { tab } of reading.values())
      if (!tab.view.webContents.isDestroyed())
        tab.view.webContents.close({ waitForBeforeUnload: false })
  }
  window.webContents.on(
    "did-start-navigation",
    (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) closeWorkspaceTabs()
    },
  )
  window.webContents.on("render-process-gone", closeWorkspaceTabs)
  for (const [name, handler] of Object.entries(handlers)) {
    ipcMain.handle(`yakitori:browser-${name}`, (event, input: unknown) => {
      requireTrustedSender(event.sender, event.senderFrame, window)
      if (typeof input !== "object" || input === null || Array.isArray(input))
        throw new TypeError("Browser request must be an object.")
      return handler(input as Record<string, unknown>)
    })
  }
  window.on("closed", () => {
    viewRequests.close()
    profile.off("will-download", preventReadDownload)
    void downloads
      .close()
      .catch((cause: unknown) =>
        console.error("Browser download shutdown failed:", cause),
      )
    for (const name of Object.keys(handlers))
      ipcMain.removeHandler(`yakitori:browser-${name}`)
    for (const tab of [
      ...tabs.values(),
      ...[...reading.values()].map((read) => read.tab),
    ]) {
      if (!tab.view.webContents.isDestroyed())
        tab.view.webContents.close({ waitForBeforeUnload: false })
    }
    tabs.clear()
    reading.clear()
  })
  return {
    async request(input, owner, signal = new AbortController().signal) {
      signal.throwIfAborted()
      if (window.isDestroyed())
        throw new BrowserControlError(
          "browser_unavailable",
          "The desktop window is closed.",
        )
      const item = (tabId: string, tab: BrowserTab) => {
        const contents = tab.view.webContents
        const url = contents.getURL()
        const title = contents.getTitle()
        return {
          target: {
            tabId,
            webContentsId: contents.id,
            instanceId: tab.instanceId,
          },
          title: title.slice(0, 2048),
          url: url.slice(0, 8192),
          ...(tab.openerTabId ? { openerTabId: tab.openerTabId } : {}),
          metadataTruncated: url.length > 8192 || title.length > 2048,
          loading: contents.isLoadingMainFrame(),
          active: tabId === activeTabId,
        }
      }
      if (input.action === "read_url") {
        const { tabId, url } = input
        // Failed native closes still consume a renderer until the owning turn drains them.
        if (reading.size >= browserMaxActiveRequests)
          throw new BrowserControlError(
            "browser_busy",
            "The background read views are busy or awaiting cleanup.",
          )
        if (tabs.has(tabId) || connections.has(tabId))
          throw new BrowserControlError(
            "browser_target_changed",
            "The requested read tab already exists.",
          )
        if (!isBrowserNavigation(url))
          throw new BrowserControlError(
            "invalid_arguments",
            "Use an HTTP(S) address without credentials.",
          )
        const tab = create(tabId, undefined, {
          read: { owner, keep: input.keep === true },
          ownerSessionId: owner.sessionId,
        })
        let entry: OwnedConnection | undefined,
          retained = false
        const loadFailed = new AbortController()
        try {
          entry = claimConnection(tabId, tab, owner, true, {
            waitForContent: true,
          })
          entry.busy = true
          const contents = tab.view.webContents
          // A usable document can precede did-finish-load (e.g. a stalled image).
          // The hidden view owns this navigation until disposal or publication.
          void contents.loadURL(url).catch((cause: unknown) => {
            loadFailed.abort(
              cause instanceof Error && "errno" in cause
                ? new BrowserControlError(
                    "browser_navigation_unconfirmed",
                    cause.message,
                    { cause },
                  )
                : cause,
            )
          })
          const readSignal = AbortSignal.any([signal, loadFailed.signal])
          await entry.connection.waitForPageContent(readSignal)
          const page = await entry.connection.readPage(input, readSignal)
          readSignal.throwIfAborted()
          if (reading.get(tabId)?.tab !== tab || contents.isDestroyed())
            throw new BrowserControlError(
              "browser_target_changed",
              "The read tab closed during observation.",
            )
          const { target, title } = item(tabId, tab)
          if (input.keep) {
            tabs.set(tabId, tab)
            publish(tabId, tab)
            reading.delete(tabId)
            retained = true
          }
          return {
            title,
            ...page,
            ...(retained ? { target } : {}),
          }
        } catch (cause) {
          if (
            !(
              cause instanceof BrowserControlError &&
              cause.code === "browser_cleanup_failed"
            )
          )
            loadFailed.signal.throwIfAborted()
          throw cause
        } finally {
          if (entry) entry.busy = false
          if (!retained)
            await confirmCleanup([
              disposeRead(tab),
              ...(entry ? [closeConnection(tabId, entry)] : []),
            ])
        }
      }
      if (input.action === "new_tab") {
        if (tabs.has(input.tabId))
          throw new BrowserControlError(
            "browser_target_changed",
            "The requested new tab already exists.",
          )
        const tab = create(input.tabId, input.url, {
          ownerSessionId: owner.sessionId,
        })
        publish(input.tabId, tab)
        return item(input.tabId, tab)
      }
      if (input.action === "target") {
        const id =
          input.tabId ??
          activeTabId ??
          (tabs.size === 1 ? tabs.keys().next().value : undefined)
        const tab = id === undefined ? undefined : tabs.get(id)
        if (!id || !tab || tab.view.webContents.isDestroyed())
          throw new BrowserControlError(
            "browser_target_changed",
            "Select an existing tab or provide its tabId.",
          )
        return { ...item(id, tab), documentRevision: tab.documentRevision }
      }
      if (input.action === "download_target")
        return { target: downloads.targetFor(input.downloadId, owner) }
      if (input.action === "list") {
        const current = [...tabs].filter(
          ([, tab]) => !tab.view.webContents.isDestroyed(),
        )
        const listed: JsonObject[] = []
        let offset = input.offset ?? 0,
          bytes = 0
        for (; offset < current.length; offset++) {
          const entry = current[offset]
          if (!entry)
            throw new Error("Browser catalog index changed synchronously.")
          const [tabId, tab] = entry
          const row = item(tabId, tab)
          const size = Buffer.byteLength(JSON.stringify(row))
          // Bound one catalog reply while keeping later targets reachable.
          if (bytes + size > 256 * 1024) break
          listed.push(row)
          bytes += size
        }
        return {
          tabs: listed,
          ...(offset < current.length ? { nextOffset: offset } : {}),
        }
      }
      const { target } = input
      const key = target.tabId
      const matchesRevision = (tab: BrowserTab) =>
        target.documentRevision === undefined ||
        tab.documentRevision === target.documentRevision
      const requireTarget = () => {
        const tab = tabs.get(key)
        if (
          !tab ||
          tab.view.webContents.isDestroyed() ||
          tab.view.webContents.id !== target.webContentsId ||
          tab.instanceId !== target.instanceId ||
          !matchesRevision(tab)
        )
          throw new BrowserControlError(
            "browser_target_changed",
            "The tab or its document changed. Inspect the current target again.",
          )
        return tab
      }
      // Downloads can outlive their tab. All other operations must identify the
      // approved target before retiring another owner's idle observation.
      if (!("downloadId" in input)) requireTarget()
      let current = connections.get(key)
      if (
        current?.busy ||
        current?.closing ||
        (current?.exclusive && !sameOwner(current.owner, owner))
      )
        throw new BrowserControlError(
          "browser_busy",
          "This browser tab has an active owner or request.",
        )
      if (current && !sameOwner(current.owner, owner)) {
        // Retiring an idle read connection also retires its owner's refs.
        // A fresh connection never inherits another turn's snapshot tokens.
        current.busy = true
        try {
          await closeConnection(key, current)
        } catch (cause) {
          // Keep the previous debugger quarantined until its own cleanup succeeds.
          current.exclusive = true
          throw new BrowserControlError(
            "browser_cleanup_pending",
            "The previous observer's debugger cleanup is unconfirmed.",
            { cause },
          )
        } finally {
          current.busy = false
        }
        signal.throwIfAborted()
        current = undefined
      }
      const exclusive = browserRequestMutates(input)
      if (
        current &&
        current.targetId === target.instanceId &&
        exclusive &&
        !current.exclusive
      ) {
        current.exclusive = true
        current.contents.setIgnoreMenuShortcuts(true)
      }
      if ("downloadId" in input) {
        if (current) current.busy = true
        try {
          // A completed file remains owned even after its original tab closes.
          // These actions use the pinned download token, not a replacement tab.
          let downloadState: JsonObject
          switch (input.action) {
            case "download_status":
              downloadState = downloads.inspect(input.downloadId, target, owner)
              break
            case "download_wait":
              downloadState = await downloads.wait(
                input.downloadId,
                target,
                owner,
                signal,
                input.timeoutMs,
              )
              break
            case "download_cancel":
              downloadState = await downloads.cancel(
                input.downloadId,
                target,
                owner,
              )
              break
            case "download_collect":
              downloadState = await downloads.collect(
                input.downloadId,
                target,
                owner,
              )
              break
            case "download_release":
              await downloads.release(input.downloadId, target, owner)
              downloadState = { downloadId: input.downloadId, released: true }
              break
          }
          return { target, ...downloadState }
        } finally {
          if (current) current.busy = false
        }
      }
      const tab = requireTarget()
      const targetAfterNavigation = (navigation: number): BrowserTarget => {
        const { documentRevision, ...instance } = target
        if (documentRevision === undefined) return target
        // Only a page-initiated document load emits will-navigate. Ignore
        // an older load finishing during a click, or a workspace takeover.
        const expectedStart =
          input.action === "navigate" || tab.commit?.inPage
            ? tab.navigation === navigation
            : tab.navigation === navigation + 1 &&
              tab.pageNavigation === tab.navigation
        // Preserve the receipt but withhold authority for another write if
        // the main frame commit is missing or ambiguous (including subframes).
        if (
          !expectedStart ||
          tab.documentRevision !== documentRevision + 1 ||
          tab.commit?.url !== tab.view.webContents.getURL()
        )
          return instance
        return { ...instance, documentRevision: tab.documentRevision }
      }
      if (input.action === "console")
        return { target, ...tab.telemetry.console(input.offset) }
      if (
        input.action === "network" &&
        !isBrowserNavigation(tab.view.webContents.getURL())
      ) {
        if (input.requestId)
          throw new BrowserControlError(
            "browser_request_stale",
            "The tab has no active network connection.",
          )
        return { target, entries: [] }
      }
      if (loads.has(target.instanceId) && input.action !== "wait")
        throw new BrowserControlError(
          "browser_busy",
          "An agent navigation is still settling for this target.",
        )
      if (
        input.action === "wait" &&
        (input.until === "load" || input.until === "url")
      ) {
        const deadline = performance.now() + (input.timeoutMs ?? 5000)
        const contents = tab.view.webContents
        const value = input.value ?? ""
        const pattern = input.regex ? parseBrowserWaitPattern(value) : undefined
        do {
          signal.throwIfAborted()
          if (tabs.get(target.tabId) !== tab || contents.isDestroyed())
            throw new BrowserControlError(
              "browser_target_changed",
              "The tab closed during the wait.",
            )
          const url = contents.getURL()
          if (
            input.until === "load"
              ? !contents.isLoadingMainFrame()
              : pattern
                ? pattern.test(url.slice(0, 8192))
                : url.includes(value)
          )
            return { target, matched: true, url }
          await delay(100, undefined, { signal })
        } while (performance.now() < deadline)
        return { target, matched: false, timedOut: true }
      }
      if (
        input.action === "back" ||
        input.action === "forward" ||
        input.action === "reload" ||
        input.action === "stop"
      ) {
        const contents = tab.view.webContents
        if (contents.getURL() !== input.fromUrl)
          throw new BrowserControlError(
            "browser_target_changed",
            "The browser URL changed before navigation.",
          )
        current?.connection.assertInputIdle()
        signal.throwIfAborted()
        const history = contents.navigationHistory
        if (
          (input.action === "back" && !history.canGoBack()) ||
          (input.action === "forward" && !history.canGoForward())
        )
          return { target, dispatched: false, url: contents.getURL() }
        tab.navigation++
        if (input.action === "back") history.goBack()
        else if (input.action === "forward") history.goForward()
        else if (input.action === "reload") contents.reload()
        else contents.stop()
        return { target, dispatched: true, url: contents.getURL() }
      }
      if (input.action === "show" || input.action === "close") {
        viewRequests.assertIdle()
        if (showing)
          throw new BrowserControlError(
            "browser_busy",
            "A workspace display request is still settling.",
          )
        current?.connection.assertInputIdle()
        const isCurrent = () =>
          !window.isDestroyed() &&
          tabs.get(target.tabId) === tab &&
          !tab.view.webContents.isDestroyed() &&
          matchesRevision(tab) &&
          tab.view.webContents.getURL() === input.fromUrl
        if (!isCurrent())
          throw new BrowserControlError(
            "browser_target_changed",
            "The browser source URL changed before displaying it.",
          )
        if (input.action === "close") {
          closeTab(target.tabId, tab)
          return { target, closed: true }
        }
        showing = true
        try {
          await viewRequests.show(target.tabId, owner, isCurrent, signal)
          if (!isCurrent())
            throw new BrowserControlError(
              "browser_target_changed",
              "The browser target changed during its display request.",
            )
          activeTabId = target.tabId
          let visible = isBrowserNavigation(input.fromUrl)
          try {
            if (visible) await waitForView(target.tabId, tab, signal)
          } catch (cause) {
            if (
              !(cause instanceof BrowserControlError) ||
              cause.code !== "browser_requires_visibility"
            )
              throw cause
            visible = false
          }
          if (!isCurrent())
            throw new BrowserControlError(
              "browser_target_changed",
              "The browser target or source URL changed while displaying it. Inspect the current target; do not replay automatically.",
            )
          return { target, selectionApplied: true, visible }
        } finally {
          showing = false
        }
      }
      if (input.action === "navigate") {
        if (!isBrowserNavigation(input.url))
          throw new BrowserControlError(
            "invalid_arguments",
            "Use an HTTP(S) destination without credentials.",
          )
        current?.connection.assertInputIdle()
        const contents = tab.view.webContents
        const assertCurrent = () => {
          signal.throwIfAborted()
          if (
            tabs.get(target.tabId) !== tab ||
            contents.isDestroyed() ||
            !matchesRevision(tab) ||
            contents.getURL() !== input.fromUrl ||
            contents.isLoadingMainFrame()
          )
            throw new BrowserControlError(
              "browser_target_changed",
              "The listed page changed or is loading. List its current URL before navigating.",
            )
        }
        assertCurrent()
        const navigationEntry =
          current ??
          (tab.ownerSessionId && isBrowserNavigation(contents.getURL())
            ? claimConnection(target.tabId, tab, owner, true, {
                allowBlank: true,
              })
            : undefined)
        if (navigationEntry) {
          navigationEntry.busy = true
          try {
            await navigationEntry.connection.enableNetwork(signal)
            assertCurrent()
          } finally {
            navigationEntry.busy = false
          }
        }
        const navigation = ++tab.navigation
        tab.requestedUrl = input.url
        delete tab.error
        const cancel = () => {
          // A later user navigation owns its load. Never stop that replacement.
          if (
            tabs.get(target.tabId) === tab &&
            tab.navigation === navigation &&
            !contents.isDestroyed()
          )
            contents.stop()
        }
        const onPreventUnload = (event: Electron.Event) => {
          // Electron can still veto after the matching CDP dialog was
          // accepted. Never override an unarmed or mismatched unload.
          if (
            !signal.aborted &&
            tab.navigation === navigation &&
            matchesRevision(tab) &&
            contents.getURL() === input.fromUrl &&
            navigationEntry?.connection.allowNavigationUnload(input.fromUrl)
          )
            event.preventDefault()
        }
        contents.on("will-prevent-unload", onPreventUnload)
        signal.addEventListener("abort", cancel, { once: true })
        loads.add(target.instanceId)
        try {
          signal.throwIfAborted()
          // Wait for Electron's load completion/rejection, including cancellation.
          // Abandoning this promise would make a retry duplicate navigation.
          await contents.loadURL(input.url)
          // Electron resolves loadURL on did-finish-load, which can precede
          // did-stop-loading clearing isLoadingMainFrame() for an immediate observe.
          if (
            !signal.aborted &&
            !contents.isDestroyed() &&
            contents.isLoadingMainFrame()
          ) {
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer)
                contents.off("did-stop-loading", done)
                contents.off("did-fail-load", done)
                contents.off("destroyed", done)
                signal.removeEventListener("abort", done)
                resolve()
              }
              const timer = setTimeout(done, 1_000)
              contents.once("did-stop-loading", done)
              contents.once("did-fail-load", done)
              contents.once("destroyed", done)
              signal.addEventListener("abort", done, { once: true })
              if (contents.isDestroyed() || !contents.isLoadingMainFrame())
                done()
            })
          }
          signal.throwIfAborted()
          if (
            tabs.get(target.tabId) !== tab ||
            contents.isDestroyed() ||
            tab.navigation !== navigation
          )
            throw new BrowserControlError(
              "browser_target_changed",
              "A later navigation or replacement superseded this load. Inspect the current tab.",
            )
          return {
            target: targetAfterNavigation(navigation),
            url: contents.getURL(),
            loaded: true,
          }
        } catch (cause) {
          if (
            cause instanceof Error &&
            "errno" in cause &&
            typeof cause.errno === "number" &&
            cause.errno < 0
          )
            throw new BrowserControlError(
              "browser_navigation_unconfirmed",
              "The requested load failed or was superseded. Inspect the current URL; do not retry automatically. " +
                cause.message,
            )
          throw cause
        } finally {
          contents.off("will-prevent-unload", onPreventUnload)
          signal.removeEventListener("abort", cancel)
          loads.delete(target.instanceId)
        }
      }
      let entry = current
      if (
        entry &&
        (entry.targetId !== target.instanceId || entry.connection.closed)
      ) {
        entry.busy = true
        try {
          await closeConnection(key, entry)
        } finally {
          entry.busy = false
        }
        entry = undefined
        requireTarget()
      }
      if (
        !entry &&
        input.action !== "observe" &&
        input.action !== "read_page" &&
        input.action !== "capture" &&
        input.action !== "text" &&
        input.action !== "wait" &&
        input.action !== "network" &&
        input.action !== "frames"
      )
        throw new BrowserControlError(
          "browser_reference_stale",
          "Observe this target in the current turn before typing.",
        )
      const waitForContent =
        input.action === "read_page" ||
        ((input.action === "observe" || input.action === "text") &&
          input.waitForContent === true)
      if (!entry) {
        entry = claimConnection(key, tab, owner, exclusive, {
          allowBlank: input.action === "network",
          waitForContent,
        })
      }
      entry.busy = true
      let observation: JsonObject
      const navigation = tab.navigation
      const previousTabs =
        input.action === "click" || input.action === "press"
          ? new Set(tabs.keys())
          : undefined
      try {
        if (waitForContent && input.action !== "observe")
          await entry.connection.waitForPageContent(
            signal,
            input.action === "text" ? input.frameReference : undefined,
          )
        switch (input.action) {
          case "drag_prepare":
          case "drag_drop":
          case "drag_cancel":
            observation = await entry.connection.drag(input, signal)
            break
          case "download_arm":
            entry.connection.assertInputIdle()
            observation = await downloads.arm(
              target,
              entry.contents,
              owner,
              input.fromUrl,
              input.url,
              signal,
            )
            break
          case "dialog_arm":
          case "dialog_answer":
          case "dialog_inspect":
          case "dialog_disarm":
            observation = await entry.connection.dialog(input, signal)
            break
          case "chooser_arm":
          case "chooser_inspect":
          case "chooser_disarm":
            observation = await entry.connection.fileChooser(input, signal)
            break
          case "frames":
            observation = await entry.connection.frames(
              input.offset ?? 0,
              signal,
            )
            break
          case "text":
            observation = await entry.connection.text(input, signal)
            break
          case "read_page":
            observation = await entry.connection.readPage(input, signal)
            break
          case "network":
            observation = await entry.connection.network(
              input.offset,
              input.requestId,
              signal,
            )
            break
          case "file_target":
            observation = await entry.connection.fileTarget(
              input.reference,
              signal,
            )
            break
          case "wait": {
            if (input.until === "load" || input.until === "url")
              throw new Error("Workspace wait was not dispatched.")
            const deadline = performance.now() + (input.timeoutMs ?? 5000)
            let matched = false
            do {
              matched = await entry.connection.matchesWait(
                input.until,
                input.value ?? "",
                signal,
              )
              if (matched) break
              await delay(100, undefined, { signal })
            } while (performance.now() < deadline)
            observation = { matched, timedOut: !matched }
            break
          }
          case "capture":
            observation = await entry.connection.capture(input, signal)
            break
          case "observe":
            observation = await entry.connection.observe(
              signal,
              input.frameReference,
              input,
            )
            break
          case "press":
            observation = await entry.connection.pressKey(input, signal)
            break
          case "select":
            observation = await entry.connection.selectOptions(input, signal)
            break
          case "upload":
          case "upload_directory":
            observation = await entry.connection.uploadFiles(input, signal)
            break
          case "click":
          case "hover":
          case "scroll":
            observation = await entry.connection.inputPointer(input, signal)
            break
          case "type":
          case "fill":
            observation = await entry.connection.inputText(input, signal)
            break
        }
      } finally {
        entry.busy = false
      }
      if (tabs.get(target.tabId) !== tab || tab.view.webContents.isDestroyed())
        throw new BrowserControlError(
          "browser_target_changed",
          "The browser tab closed during observation.",
        )
      const openedTabs = previousTabs
        ? [...tabs].flatMap(([tabId, child]) =>
            !previousTabs.has(tabId) && child.openerTabId === key
              ? [{ tabId, openerTabId: key }]
              : [],
          )
        : []
      return {
        target:
          observation.effect === "navigated"
            ? targetAfterNavigation(navigation)
            : target,
        ...observation,
        ...(openedTabs.length ? { openedTabs } : {}),
      }
    },
    finishTurn,
    async closeSession(sessionId) {
      await confirmCleanup([
        Promise.resolve().then(() => viewRequests.closeSession(sessionId)),
        ...[...connections.entries()]
          .filter(([, entry]) => entry.owner.sessionId === sessionId)
          .map(async ([key, entry]) => {
            entry.busy = true
            try {
              await closeConnection(key, entry)
            } finally {
              entry.busy = false
            }
          }),
        downloads.finishSession(sessionId),
        ...[...reading.values()]
          .filter((read) => read.owner.sessionId === sessionId)
          .map((read) => disposeRead(read.tab)),
      ])
    },
  }
}

function requireTabId(input: Record<string, unknown>): string {
  if (typeof input.tabId !== "string" || !input.tabId.trim())
    throw new TypeError("Browser tab ID is required.")
  return input.tabId
}
