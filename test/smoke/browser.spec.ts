import { once } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join, resolve } from "node:path"
import { expect, type Page, test, type WebSocketRoute } from "@playwright/test"
import { parse, stringify } from "smol-toml"
import { SessionDatabase } from "../../src/core/session-database.ts"
import {
  type ServerProcess,
  spawnServerProcess,
} from "../../src/desktop/server-process.ts"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import type { BrowserOwnerChangedNotification } from "../../src/protocol/rpc-methods.ts"
import type {
  WorkspaceBrowserBridge,
  WorkspaceBrowserShowRequest,
  WorkspaceBrowserShowResult,
  WorkspaceBrowserState,
} from "../../src/protocol/workspace-browser.ts"
import {
  computerPreviewCatalog,
  computerPreviewFrame,
} from "../fixtures/computer-preview.ts"
import {
  createSmokeEnvironment,
  enableDeveloperTools,
  replaceInlineEditText,
  runBudgetedGoal,
  runConversationHistoryFlow,
  runExternalEngineFlow,
  runFauxTurn,
  runIndependentSessionFlow,
  runProviderFlow,
  smokePdfBytes,
} from "./fixtures.ts"

test("conversation history opens at the latest prompt and loads older search targets", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_GUI_DIR:
          environment.env.YAKITORI_GUI_DIR ?? resolve("dist/gui"),
      },
    })
    await page.goto(server.url)
    await runConversationHistoryFlow(page)
    expect(errors).toEqual([])
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("healthy conversations remain usable alongside a session with invalid metadata", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    const owner = await SessionDatabase.open(
      join(environment.root, "home", "sessions"),
    )
    try {
      // Seed a head whose metadata cannot be decoded before the application
      // rebuilds its projections and opens the healthy conversation.
      owner.connection.exec(`BEGIN;
        INSERT INTO segments(id, identity) VALUES ('session_invalid','{}');
        INSERT INTO sessions VALUES ('session_invalid','session_invalid','2026-01-01');
        COMMIT;`)
    } finally {
      await owner.close()
    }
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await runFauxTurn(page)
    await page.reload()
    const session = page.locator(
      '.sidebar-session [data-sidebar-drag="session"]',
    )
    await expect(session).toBeVisible()
    await session.click()
    await expect(
      page.getByRole("main").getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("textbox", { name: "Message the Mate" }),
    ).toBeVisible()
    await expect(
      page.getByText("Unexpected server error.", { exact: true }),
    ).toHaveCount(0)
    expect(errors).toEqual([])
  } finally {
    try {
      await server?.stop()
    } finally {
      await environment.cleanup()
    }
  }
})

test("a message search result lets readers expand the recorded activity", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    await writeFile(
      join(environment.root, "workspace", "README.md"),
      "Recorded tool output marker",
    )
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_FAUX_SCENARIO: "file",
        YAKITORI_GUI_DIR:
          environment.env.YAKITORI_GUI_DIR ?? resolve("dist/gui"),
      },
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await page
      .getByRole("textbox", { name: "Message the Mate" })
      .fill("Inspect the workspace")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByText("Read README.md via faux tool loop.", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Search sessions", exact: true })
      .click()
    const dialog = page.getByRole("dialog")
    await expect(
      dialog.getByRole("checkbox", { name: "Search tool activity" }),
    ).toHaveCount(0)
    await page
      .getByRole("textbox", { name: "Search sessions" })
      .fill("via faux tool loop")
    await dialog.getByRole("button", { name: /via faux tool loop/ }).click()
    await expect(dialog.locator("[data-find-current]")).toContainText(
      "Read README.md via faux tool loop.",
    )
    await dialog.getByRole("button", { name: /^(Activity|Worked for)/ }).click()
    await dialog.getByRole("button", { name: /^Read .*README\.md/ }).click()
    await expect(
      dialog.getByText("Recorded tool output marker", { exact: false }).first(),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("browser attachment picker uploads bytes and removes abandoned staging files", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    expect(await page.evaluate(() => window.yakitoriDesktop)).toBeUndefined()
    const file = join(environment.root, "workspace", "smoke.png")
    const bytes = await readFile(file)
    await page.getByRole("button", { name: "Add context" }).click()
    const chooser = page.waitForEvent("filechooser")
    await page.getByRole("option", { name: "Add images or PDFs" }).click()
    const upload = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        response.url().includes("/attachments/uploads/"),
    )
    await (await chooser).setFiles(file)
    const response = await upload
    expect(response.status()).toBe(200)
    await expect(
      page.getByRole("button", { name: "Preview smoke.png", exact: true }),
    ).toBeVisible()
    const preview = page
      .getByRole("button", { name: "Preview smoke.png", exact: true })
      .locator("img")
    const source = await preview.getAttribute("src")
    if (!source) throw new Error("Missing attachment preview source")
    const stored = await page.request.get(source)
    expect(stored.status()).toBe(200)
    // File-backed request bodies are not exposed by every browser debugger.
    // Read back the actual stored asset to verify the end-to-end byte transfer.
    expect(await stored.body()).toEqual(bytes)
    const discarded = page.waitForResponse(
      (result) =>
        result.request().method() === "DELETE" &&
        result.url() === response.url(),
    )
    // Images live outside the text document and are removed by their own action.
    await page
      .getByRole("button", { name: "Remove smoke.png", exact: true })
      .click()
    expect((await discarded).ok()).toBe(true)
    await expect(
      page.getByRole("button", { name: "Preview smoke.png", exact: true }),
    ).toHaveCount(0)
    expect((await page.request.get(source)).status()).toBe(404)
    expect(errors).toEqual([])
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("image-only messages show their thumbnails in one row without a text bubble", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    const bytes = await readFile(
      join(environment.root, "workspace", "smoke.png"),
    )
    const names = ["one.png", "two.png", "three.png", "four.png", "five.png"]
    await page.getByRole("button", { name: "Add context" }).click()
    const chooser = page.waitForEvent("filechooser")
    await page.getByRole("option", { name: "Add images or PDFs" }).click()
    await (await chooser).setFiles(
      names.map((name) => ({ name, mimeType: "image/png", buffer: bytes })),
    )
    await page.getByRole("button", { name: "Send", exact: true }).click()

    const transcript = page.locator(".conversation-content")
    await expect(
      transcript.getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    // A wide transcript could fit all five thumbnails even if the row wraps.
    await page.setViewportSize({ width: 480, height: 800 })
    const images = transcript
      .getByRole("img", { name: /\.png$/ })
      .filter({ visible: true })
    await expect
      .poll(() =>
        images.evaluateAll((nodes) =>
          nodes.map((node) =>
            node instanceof HTMLImageElement && node.naturalWidth > 0
              ? node.alt
              : null,
          ),
        ),
      )
      .toEqual(names)
    await expect(
      transcript.locator(".message-bubble").filter({ visible: true }),
    ).toHaveCount(0)
    await expect(transcript).not.toContainText(/\[Image \d+\]/, {
      useInnerText: true,
    })
    const bounds = await images.evaluateAll((nodes) =>
      nodes.map((node) => {
        const { left, right, top } = node.getBoundingClientRect()
        return { left, right, top }
      }),
    )
    for (const [index, current] of bounds.entries()) {
      const previous = bounds[index - 1]
      if (!previous) continue
      expect(current.top).toBeCloseTo(previous.top, 0)
      expect(current.left).toBeGreaterThanOrEqual(previous.right)
    }
    const lastPreview = { name: "Preview five.png", exact: true }
    await transcript.getByRole("button", lastPreview).click()
    await expect(page.getByRole("dialog", lastPreview)).toBeVisible()
  } finally {
    try {
      await server?.stop()
    } finally {
      await environment.cleanup()
    }
  }
})

type BrowserViewSmoke = {
  tabs: string[]
  claims: string[]
  completed: { requestId: string; result: WorkspaceBrowserShowResult }[]
  emit: (request: WorkspaceBrowserShowRequest) => void
  emitState: (state: WorkspaceBrowserState) => void
}

test("browser display requests respect session ownership and takeover follows the selected tab's owning turn", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  let renderer: WebSocketRoute | undefined
  const takeovers: unknown[] = []
  await page.routeWebSocket("**/rpc", (socket) => {
    renderer = socket
    const peer = socket.connectToServer()
    socket.onMessage((message) => {
      if (typeof message === "string") {
        const frame = JSON.parse(message) as {
          id?: number
          method?: string
          params?: unknown
        }
        if (frame.method === "browser/takeover") {
          takeovers.push(frame.params)
          socket.send(
            JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }),
          )
          return
        }
      }
      peer.send(message)
    })
  })
  const notifyOwner = (params: BrowserOwnerChangedNotification) => {
    if (!renderer) throw new Error("Missing renderer connection")
    renderer.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "browser/ownerChanged",
        params,
      }),
    )
  }
  await page.addInitScript(() => {
    let listener: ((request: WorkspaceBrowserShowRequest) => void) | undefined
    const stateListeners = new Set<(state: WorkspaceBrowserState) => void>()
    const state: BrowserViewSmoke = {
      tabs: [],
      claims: [],
      completed: [],
      emit(request) {
        if (!listener) throw new Error("Display listener is not mounted")
        listener(request)
      },
      emitState(tab) {
        for (const listener of stateListeners) listener(tab)
      },
    }
    const browser: WorkspaceBrowserBridge = {
      async create({ tabId }) {
        if (!state.tabs.includes(tabId)) state.tabs.push(tabId)
        return {
          tabId,
          title:
            tabId === "agent_tab_fixture" ? "Agent fixture" : "Owned browser",
          url: "https://example.test/",
          loading: false,
          canGoBack: false,
          canGoForward: false,
        }
      },
      async navigate() {},
      async action() {},
      async viewport() {
        return undefined
      },
      async setContextMenuLabels() {},
      async close() {},
      async claimShow({ requestId }) {
        state.claims.push(requestId)
        return requestId !== "cancelled"
      },
      async completeShow(input) {
        state.completed.push(input)
        return true
      },
      onShowRequest(fn) {
        listener = fn
        return () => {
          listener = undefined
        }
      },
      onState(fn) {
        stateListeners.add(fn)
        return () => {
          stateListeners.delete(fn)
        }
      },
      onSelection() {
        return () => {}
      },
      onShortcut() {
        return () => {}
      },
    }
    Object.defineProperty(window, "yakitoriDesktop", { value: { browser } })
    Reflect.set(window, "browserViewSmoke", state)
  })
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await runFauxTurn(page)
    const client = createAppRpcClient({ apiBase: server.url })
    const { sessions } = await client.request("workbench/list", {})
    expect(sessions).toHaveLength(1)
    const ownerSessionId = sessions[0]?.id
    if (!ownerSessionId) throw new Error("Missing owning session")
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await page.getByRole("button", { name: "Browser", exact: true }).click()
    const tab = page.getByRole("tab", { name: "Owned browser", exact: true })
    await expect(tab).toHaveAttribute("aria-selected", "true")
    const tabId = await page.evaluate(
      () =>
        (Reflect.get(window, "browserViewSmoke") as BrowserViewSmoke).tabs[0],
    )
    if (!tabId) throw new Error("Missing owned browser tab")
    await page
      .getByRole("button", { name: "Hide workspace", exact: true })
      .click()
    const workspace = page.getByRole("complementary", {
      name: "Workspace",
      exact: true,
    })
    const emit = (requestId: string, owner = ownerSessionId) =>
      page.evaluate(
        (request) => {
          ;(Reflect.get(window, "browserViewSmoke") as BrowserViewSmoke).emit(
            request,
          )
        },
        { requestId, ownerSessionId: owner, tabId },
      )
    await emit("foreign", "another-session")
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (Reflect.get(window, "browserViewSmoke") as BrowserViewSmoke)
              .completed,
        ),
      )
      .toEqual([{ requestId: "foreign", result: "refused" }])
    await emit("cancelled")
    await emit("applied")
    await expect(workspace).toBeVisible()
    await expect(tab).toHaveAttribute("aria-selected", "true")
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            (Reflect.get(window, "browserViewSmoke") as BrowserViewSmoke)
              .completed,
        ),
      )
      .toEqual([
        { requestId: "foreign", result: "refused" },
        { requestId: "applied", result: "applied" },
      ])
    expect(
      await page.evaluate(
        () =>
          (Reflect.get(window, "browserViewSmoke") as BrowserViewSmoke).claims,
      ),
    ).toEqual(["cancelled", "applied"])
    // A lease can arrive before the native tab is published to the workspace.
    const agentTabId = "agent_tab_fixture"
    const owner = { sessionId: ownerSessionId, turnId: "turn_browser_fixture" }
    notifyOwner({ tabId: agentTabId, owner })
    await page.evaluate((sessionId) => {
      ;(Reflect.get(window, "browserViewSmoke") as BrowserViewSmoke).emitState({
        tabId: "agent_tab_fixture",
        ownerSessionId: sessionId,
        title: "Agent fixture",
        url: "https://example.test/agent",
        loading: false,
        canGoBack: false,
        canGoForward: false,
      })
    }, ownerSessionId)
    await expect(tab).toHaveAttribute("aria-selected", "true")
    const agentTab = page.getByRole("tab", { name: "Agent fixture" })
    await expect(agentTab).toHaveAttribute("aria-selected", "false")
    const anyTakeover = workspace.getByRole("button", { name: /take over/i })
    await expect(anyTakeover).toHaveCount(0)
    await agentTab.click()
    const label = "Stop turn and take over"
    const takeover = workspace.getByRole("button", { name: label, exact: true })
    await expect(takeover).toHaveText(label)
    await tab.click()
    await expect(anyTakeover).toHaveCount(0)
    await agentTab.click()
    await takeover.click()
    await expect
      .poll(() => takeovers)
      .toEqual([{ tabId: agentTabId, expectedOwner: owner }])
    notifyOwner({ tabId: agentTabId, owner: null })
    await expect(anyTakeover).toHaveCount(0)
    await expect(agentTab).toHaveAttribute("aria-selected", "true")
    expect(errors).toEqual([])
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("live computer preview renders decoded frames and pointer positions and sends Stop", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const logs: string[] = [],
    errors: string[] = []
  const requests: { method: string; params: unknown }[] = []
  let finishTakeover: (() => void) | undefined
  const frame = computerPreviewFrame()
  let server: ServerProcess | undefined
  page.on("pageerror", (error) => errors.push(error.message))
  // Renderer-only verification: the owned native bridge is covered by the
  // separate process/native tests. All other application RPC remains real.
  await page.routeWebSocket("**/rpc", (socket) => {
    const peer = socket.connectToServer()
    peer.onMessage((message) => socket.send(message))
    socket.onMessage((message) => {
      if (typeof message !== "string") {
        peer.send(message)
        return
      }
      const sent = JSON.parse(message) as {
        id?: number
        method?: string
        params?: unknown
      }
      if (sent.method === "computer/takeover") {
        requests.push({ method: sent.method, params: sent.params })
        finishTakeover = () =>
          socket.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: sent.id,
              result: {
                available: true,
                connected: false,
                backend: "yakitori-native",
                serverName: "computer",
                tools: [],
              },
            }),
          )
        return
      }
      let result: unknown
      if (sent.method === "computer/status")
        result = {
          available: true,
          connected: true,
          backend: "yakitori-native",
          serverName: "computer",
          tools: ["observe", "input", "app"],
          permissions: { accessibility: true, screenRecording: true },
        }
      else if (sent.method === "computer/preview/catalog")
        result = computerPreviewCatalog
      else if (sent.method === "computer/preview/capture") result = frame
      else if (sent.method === "computer/preview/stop") result = {}
      else {
        peer.send(message)
        return
      }
      if (sent.method)
        requests.push({ method: sent.method, params: sent.params })
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result }))
    })
  })
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
      onStdout: (line) => logs.push(line),
      onStderr: (line) => logs.push(line),
    })
    await page.goto(server.url)
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await page.getByRole("button", { name: "Computer", exact: true }).click()
    const preview = page.getByRole("region", { name: "Live computer preview" })
    await expect(
      preview.getByRole("combobox", { name: "Preview target", exact: true }),
    ).toHaveText("Owned fixture window")
    expect(
      requests.filter((entry) => entry.method === "computer/preview/capture"),
    ).toHaveLength(0)
    await preview
      .getByRole("button", { name: "Start preview", exact: true })
      .click()
    const image = preview.getByRole("img", {
      name: "Live computer preview",
      exact: true,
    })
    await expect
      .poll(() =>
        image.evaluate((node) => {
          const image = node as HTMLImageElement
          return (
            image.complete &&
            image.naturalWidth === 200 &&
            image.naturalHeight === 100
          )
        }),
      )
      .toBe(true)
    await image.scrollIntoViewIfNeeded()
    const imageBounds = await image.boundingBox(),
      pointerBounds = await preview
        .getByRole("img", { name: "Pointer position" })
        .boundingBox()
    expect(imageBounds).not.toBeNull()
    expect(pointerBounds).not.toBeNull()
    if (!imageBounds || !pointerBounds)
      throw new Error("Preview geometry is unavailable")
    expect(
      Math.abs(
        pointerBounds.x +
          pointerBounds.width / 2 -
          (imageBounds.x + imageBounds.width * 0.2),
      ),
    ).toBeLessThan(2)
    expect(
      Math.abs(
        pointerBounds.y +
          pointerBounds.height / 2 -
          (imageBounds.y + imageBounds.height * 0.3),
      ),
    ).toBeLessThan(2)
    await page.screenshot({ path: testInfo.outputPath("live-preview.png") })
    await preview
      .getByRole("button", { name: "Enlarge live computer preview" })
      .click()
    await expect(
      page.getByRole("dialog", { name: "Preview Live computer preview" }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Close preview", exact: true })
      .click()
    await preview
      .getByRole("button", { name: "Record preview", exact: true })
      .click()
    const captureCount = () =>
      requests.filter((entry) => entry.method === "computer/preview/capture")
        .length
    const startedAt = captureCount()
    await expect.poll(captureCount).toBeGreaterThanOrEqual(startedAt + 2)
    await preview
      .getByRole("button", { name: "Stop recording", exact: true })
      .click()
    const video = preview.getByLabel("Recorded computer preview")
    await expect
      .poll(() =>
        video.evaluate((node) => (node as HTMLVideoElement).readyState),
      )
      .toBeGreaterThanOrEqual(2)
    const pixels = await video.evaluate((node) => {
      const video = node as HTMLVideoElement,
        canvas = document.createElement("canvas")
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const drawing = canvas.getContext("2d")
      if (!drawing) throw new Error("Missing video drawing context")
      drawing.drawImage(video, 0, 0)
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        background: [...drawing.getImageData(10, 10, 1, 1).data],
        pointer: [...drawing.getImageData(40, 30, 1, 1).data],
      }
    })
    expect(pixels.width).toBe(200)
    expect(pixels.height).toBe(100)
    for (const [index, expected] of [18, 52, 86].entries())
      expect(
        Math.abs((pixels.background[index] ?? -1000) - expected),
      ).toBeLessThan(10)
    expect(pixels.pointer.slice(0, 3).every((value) => value > 240)).toBe(true)
    await video.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath("recorded-preview.png") })
    const download = page.waitForEvent("download")
    await preview
      .getByRole("link", { name: "Save recording", exact: true })
      .click()
    const saved = await download,
      path = await saved.path()
    if (!path) throw new Error("Preview recording was not downloaded")
    expect(saved.suggestedFilename()).toMatch(/^yakitori-preview-.*\.webm$/)
    expect([...(await readFile(path)).subarray(0, 4)]).toEqual([
      26, 69, 223, 163,
    ])
    const firstClip = await video.getAttribute("src")
    await preview
      .getByRole("button", { name: "Record preview", exact: true })
      .click()
    const nextStartedAt = captureCount()
    await expect.poll(captureCount).toBeGreaterThanOrEqual(nextStartedAt + 2)
    await preview
      .getByRole("button", { name: "Stop preview", exact: true })
      .click()
    await expect(
      preview.getByRole("button", { name: "Record preview", exact: true }),
    ).toBeDisabled()
    await expect.poll(() => video.getAttribute("src")).not.toBe(firstClip)
    await expect(preview.getByRole("status")).toHaveText("Paused")
    await expect
      .poll(
        () =>
          requests.filter((entry) => entry.method === "computer/preview/stop")
            .length,
      )
      .toBeGreaterThan(0)
    expect(
      requests.find((entry) => entry.method === "computer/preview/capture")
        ?.params,
    ).toMatchObject({ target: computerPreviewCatalog.targets[0]?.target })
    await page
      .getByRole("button", { name: "Take over computer", exact: true })
      .click()
    await expect(
      page.getByRole("button", {
        name: "Waiting for input release…",
        exact: true,
      }),
    ).toBeDisabled()
    await expect(
      page.getByRole("button", { name: "Connect computer", exact: true }),
    ).toHaveCount(0)
    if (!finishTakeover) throw new Error("Takeover request was not sent")
    finishTakeover()
    await expect(
      page.getByRole("button", { name: "Connect computer", exact: true }),
    ).toBeEnabled()
    expect(errors).toEqual([])
  } catch (cause) {
    await testInfo.attach("server.log", {
      body: logs.join("\n"),
      contentType: "text/plain",
    })
    throw cause
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("new Kimi, OpenAI and xAI accounts default to Responses and persist Kimi K3", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const endpoint = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: [{ id: "kimi-k3" }] }))
  })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  const address = endpoint.address()
  if (!address || typeof address === "string")
    throw new Error("Missing catalog endpoint")
  const baseURL = `http://127.0.0.1:${address.port}/v1`
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        MOONSHOT_API_KEY: "",
        YAKITORI_GUI_DIR: resolve("dist/gui"),
      },
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page
      .getByRole("button", { name: "Providers & accounts", exact: true })
      .click()
    await page.getByRole("button", { name: "Add account", exact: true }).click()
    for (const [name, defaultBaseURL] of [
      ["OpenAI", "https://api.openai.com/v1"],
      ["xAI", "https://api.x.ai/v1"],
      ["Kimi API", "https://api.moonshot.ai/v1"],
    ] as const) {
      await page.getByRole("button", { name, exact: true }).click()
      const editor = page.getByRole("dialog", { name, exact: true })
      await editor.getByText("Advanced settings", { exact: true }).click()
      await expect(editor.getByLabel("API protocol")).toHaveText(
        "OpenAI Responses",
      )
      await expect(editor.getByLabel("API base URL")).toHaveValue(
        defaultBaseURL,
      )
      if (name !== "Kimi API") {
        await editor
          .getByRole("button", { name: "Cancel", exact: true })
          .click()
        continue
      }
      await editor
        .getByText("Model defaults (optional)", { exact: true })
        .click()
      await expect(editor.getByText("kimi-k3", { exact: true })).toBeVisible()
      await editor.getByLabel("Account name").fill("Smoke Kimi")
      // Catalog discovery stays on the owned endpoint before credentials are
      // entered; this smoke never sends a key or model request to Kimi.
      await editor.getByLabel("API base URL").fill(baseURL)
      await editor.getByLabel("API key", { exact: true }).fill("smoke-key")
      await editor
        .getByRole("button", { name: "Add account", exact: true })
        .click()
      await expect(editor).toHaveCount(0)
    }
    await page.reload()
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page
      .getByRole("button", { name: "Providers & accounts", exact: true })
      .click()
    await page.getByRole("button", { name: /^Smoke Kimi/ }).click()
    await expect(page.getByText("kimi-k3", { exact: true })).toBeVisible()
    await page
      .getByRole("button", { name: "Edit connection", exact: true })
      .click()
    const saved = page.getByRole("dialog", { name: "Smoke Kimi", exact: true })
    await saved.getByText("Advanced settings", { exact: true }).click()
    await expect(saved.getByLabel("API protocol")).toHaveText(
      "OpenAI Responses",
    )
    await expect(saved.getByLabel("API base URL")).toHaveValue(baseURL)
  } finally {
    await server?.stop()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      endpoint.close((error) => (error ? reject(error) : resolve())),
    )
    await environment.cleanup()
  }
})

test("edit and undo replace history in one session across open windows", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let observer: Page | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await enableDeveloperTools(page)
    await runFauxTurn(page)
    client = createAppRpcClient({ apiBase: server.url })
    const original = (await client.request("workbench/list", {})).sessions[0]
    if (!original || !("rolloutId" in original))
      throw new Error("Missing original session")
    await client.request("sidebar/update", {
      type: "session",
      sessionId: original.id,
      title: "Stable conversation",
      sectionId: "pinned",
    })
    observer = await page.context().newPage()
    await observer.goto(server.url)
    await observer
      .getByRole("button", { name: "Stable conversation", exact: true })
      .click()
    await expect(
      observer.getByRole("main").getByText("Check the CI smoke flow.", {
        exact: true,
      }),
    ).toBeVisible()
    const composer = page.getByRole("textbox", { name: "Message the Mate" })
    await composer.fill("Unsent follow-up")
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await page.getByRole("button", { name: "Project files", exact: true }).click()
    await page
      .getByRole("main")
      .getByRole("button", { name: "Edit & resubmit", exact: true })
      .click()
    await replaceInlineEditText(page, "Edited stable prompt")
    await page
      .locator(".conversation-inline-edit")
      .getByRole("button", { name: "Send", exact: true })
      .click()
    for (const window of [page, observer]) {
      const main = window.getByRole("main")
      await expect(
        main.getByText("Edited stable prompt", { exact: true }),
      ).toBeVisible()
      await expect(
        main.getByText("Check the CI smoke flow.", { exact: true }),
      ).toHaveCount(0)
      await expect(
        main.getByText("Hello from faux.", { exact: true }),
      ).toBeVisible()
      await expect(
        window.getByRole("button", { name: "Interrupt", exact: true }),
      ).toHaveCount(0)
    }
    await expect(composer).toHaveText("Unsent follow-up")
    await expect(
      page.getByRole("tab", { name: "Files", exact: true }),
    ).toHaveAttribute("aria-selected", "true")
    const edited = page
      .getByRole("main")
      .locator('[data-context-kind="message"]')
      .filter({ hasText: "Edited stable prompt" })
    const inputId = await edited.getAttribute("data-context-message-id")
    if (!inputId) throw new Error("Missing edited input")
    const replacement = (await client.request("workbench/list", {})).sessions
    expect(replacement).toHaveLength(1)
    const replaced = replacement[0]
    if (!replaced || !("rolloutId" in replaced))
      throw new Error("Missing replacement session")
    expect(replaced.id).toBe(original.id)
    expect(replaced.rolloutId).not.toBe(original.rolloutId)
    const undone = await client.request("session/revert", {
      sessionId: original.id,
      atInputId: inputId,
      reason: "undo",
    })
    expect(undone.session.id).toBe(original.id)
    for (const window of [page, observer]) {
      await expect(
        window.getByRole("main").getByText("Edited stable prompt", {
          exact: true,
        }),
      ).toHaveCount(0)
      await expect(
        window.getByRole("main").getByText("Hello from faux.", { exact: true }),
      ).toHaveCount(0)
    }
    await expect(composer).toHaveText("Unsent follow-up")
    const listed = (await client.request("workbench/list", {})).sessions
    expect(listed.map(({ id }) => id)).toEqual([original.id])
    expect(listed[0]).toMatchObject({
      title: "Stable conversation",
      sectionId: "pinned",
    })
    await observer.reload()
    await observer
      .getByRole("button", { name: "Stable conversation", exact: true })
      .click()
    await expect(
      observer.getByRole("main").getByRole("heading", {
        name: "What should we build in workspace?",
        exact: true,
      }),
    ).toBeVisible()
    await expect(
      observer.getByRole("button", { name: "New session project" }),
    ).toHaveText("workspace")
  } finally {
    client?.close()
    await observer?.close()
    await server?.stop()
    await environment.cleanup()
  }
})

test("independent sessions route cross-provider models and appear in the sidebar", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await runIndependentSessionFlow(page, testInfo)
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("interface language switches immediately and survives a reload", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await expect(page.locator(".new-session-scope")).toHaveText("workspace?")
    await page
      .getByRole("textbox", { name: "Message the Mate" })
      .fill("Keep this draft")
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("combobox", { name: "Language", exact: true }).click()
    await page.getByRole("option", { name: "简体中文", exact: true }).click()
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    await expect(page.getByRole("region", { name: "通用设置" })).toBeVisible()
    await expect(page.getByRole("combobox", { name: "界面语言" })).toHaveText(
      "简体中文",
    )
    await page.getByRole("button", { name: "返回应用", exact: true }).click()
    const zhHeading = page.getByRole("heading", {
      name: "想在 workspace 中做些什么？",
    })
    await expect(zhHeading).toBeVisible()
    const zhGaps = await zhHeading.evaluate((heading) => {
      const button = heading.querySelector(".new-session-project")
      if (!button) throw new Error("Missing project button in welcome heading")
      const walker = document.createTreeWalker(heading, NodeFilter.SHOW_TEXT)
      let before: { node: Text; index: number } | undefined
      let after: { node: Text; index: number } | undefined
      let seenButton = false
      while (walker.nextNode()) {
        const node = walker.currentNode as Text
        if (button.contains(node)) {
          seenButton = true
          continue
        }
        const text = node.data
        if (!seenButton) {
          for (let i = text.length - 1; i >= 0; i -= 1) {
            if (!/\s/.test(text[i] ?? "")) {
              before = { node, index: i }
              break
            }
          }
        } else if (!after) {
          for (let i = 0; i < text.length; i += 1) {
            if (!/\s/.test(text[i] ?? "")) {
              after = { node, index: i }
              break
            }
          }
        }
      }
      if (!before || !after) {
        throw new Error("Missing surrounding text in welcome heading")
      }
      const range = document.createRange()
      range.setStart(before.node, before.index)
      range.setEnd(before.node, before.index + 1)
      const beforeRect = range.getBoundingClientRect()
      range.setStart(after.node, after.index)
      range.setEnd(after.node, after.index + 1)
      const afterRect = range.getBoundingClientRect()
      const buttonRect = button.getBoundingClientRect()
      return {
        leftGap: buttonRect.left - beforeRect.right,
        rightGap: afterRect.left - buttonRect.right,
      }
    })
    expect(zhGaps.leftGap).toBeGreaterThan(2)
    expect(zhGaps.rightGap).toBeGreaterThan(2)
    expect(Math.abs(zhGaps.rightGap - zhGaps.leftGap)).toBeLessThan(2)
    await expect(
      page.getByRole("textbox", { name: "给 Mate 发消息" }),
    ).toHaveText("Keep this draft")

    await page.reload()
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    await page.getByRole("button", { name: "显示工作区", exact: true }).click()
    await expect(
      page.getByRole("button", { name: "浏览器", exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "设置", exact: true }).click()
    await page.getByRole("combobox", { name: "界面语言" }).click()
    await page.getByRole("option", { name: "English", exact: true }).click()
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(
      page.getByRole("region", { name: "General settings" }),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("shared selects keep preferences, keyboard focus and popup bounds", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.setViewportSize({ width: 960, height: 600 })
    await page.goto(server.url)
    const sidebar = page.getByRole("separator", { name: "Sidebar width" })
    const settings = page.getByRole("button", { name: "Settings", exact: true })
    const form = page.getByRole("region", { name: "General settings" })
    await settings.click()
    await expect(form).toBeVisible()
    const initialWidth = await form.evaluate((node) => node.clientWidth)
    await page.getByRole("button", { name: "Back to app" }).click()
    const previousWidth = await sidebar.getAttribute("aria-valuenow")
    await sidebar.press("ArrowRight")
    await expect(sidebar).not.toHaveAttribute(
      "aria-valuenow",
      previousWidth ?? "",
    )
    await settings.click()
    await expect(form).toBeVisible()
    expect(await form.evaluate((node) => node.clientWidth)).toBe(initialWidth)
    const appearance = page.getByRole("combobox", { name: "Appearance" })
    await appearance.focus()
    await page.keyboard.press("ArrowDown")
    await expect(
      page.getByRole("option", { name: "Light", exact: true }),
    ).toBeFocused()
    await page.keyboard.press("ArrowDown")
    await expect(
      page.getByRole("option", { name: "Dark", exact: true }),
    ).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(appearance).toHaveText("Dark")
    await expect(appearance).toBeFocused()
    await expect(page.locator("html")).toHaveClass(/dark/)
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark")

    await page
      .getByRole("button", { name: "Notifications", exact: true })
      .click()
    const notifications = page.getByRole("combobox", {
      name: "When work finishes",
    })
    await notifications.click()
    await page.keyboard.press("Escape")
    await expect(notifications).toBeFocused()
    await expect(
      page.getByRole("region", { name: "Notification settings" }),
    ).toBeVisible()
    await notifications.click()
    await page.getByRole("option", { name: "Never", exact: true }).click()
    await expect(
      page.getByRole("switch", { name: "Notification sound" }),
    ).toBeDisabled()

    await page.reload()
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark")
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(appearance).toHaveText("Dark")
    await page
      .getByRole("button", { name: "Notifications", exact: true })
      .click()
    await expect(notifications).toHaveText("Never")
    await page.setViewportSize({ width: 560, height: 720 })
    await notifications.click()
    const bounds = await page.getByRole("listbox").boundingBox()
    if (!bounds) throw new Error("Select popup has no visible bounds")
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(560)
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(720)
    await page.keyboard.press("Escape")
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("a saved model survives account edits and can be replaced after removal", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const configPath = join(environment.root, "home", "config.toml")
  const logs: string[] = []
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const endpoint = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ data: [{ id: "coder" }] }))
  })
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    endpoint.listen(0, "127.0.0.1")
    await once(endpoint, "listening")
    const address = endpoint.address()
    if (!address || typeof address === "string")
      throw new Error("Missing model catalog server")
    const choice = { provider: "deepseek", model: "coder" }
    await writeFile(configPath, stringify(choice))
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
      onStdout: (line) => logs.push(line),
      onStderr: (line) => logs.push(line),
    })
    client = createAppRpcClient({ apiBase: server.url })
    const selector = page.getByRole("button", {
      name: "Select model and effort",
    })
    await page.goto(server.url)
    await expect(selector).toHaveText("Select model")
    for (const edited of [false, true]) {
      const displayName = edited ? "Renamed model" : "Friendly model"
      await client.request("provider/configuration/write", {
        id: "vendor-account",
        configuration: {
          name: edited ? "Renamed account" : "Original account",
          service: "deepseek",
          authentication: "none",
          baseURL: `http://127.0.0.1:${address.port}/${edited ? "edited" : "original"}/v1`,
          wireApi: edited ? "openai_responses" : "openai_chat_completions",
          models: [{ id: "coder", displayName }],
        },
      })
      await page.reload()
      await expect(selector).toHaveText(displayName)
      expect(
        (await client.request("provider/list", {})).userPreference,
      ).toEqual(choice)
    }
    await client.request("provider/configuration/delete", {
      id: "vendor-account",
    })
    await page.reload()
    await expect(selector).toHaveText("Select model")
    expect((await client.request("provider/list", {})).userPreference).toEqual(
      choice,
    )
    expect(parse(await readFile(configPath, "utf8"))).toMatchObject(choice)
    await page.screenshot({
      path: testInfo.outputPath("model-unavailable.png"),
    })
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await selector.click()
    await expect(page.getByRole("button", { name: /^Default/ })).toHaveCount(0)
    await page.getByRole("button", { name: "scripted", exact: true }).click()
    await page
      .getByRole("textbox", { name: "Message the Mate" })
      .fill("Test model selection recovery.")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByRole("main").getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await expect
      .poll(async () => parse(await readFile(configPath, "utf8")).provider)
      .toBe("faux")
    await page.reload()
    await expect(
      page.getByRole("button", { name: "Select model and effort" }),
    ).toContainText("scripted")
    await page.screenshot({ path: testInfo.outputPath("model-recovered.png") })
    expect(errors).toEqual([])
  } finally {
    client?.close()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve) => endpoint.close(() => resolve()))
    await testInfo.attach("server.log", {
      body: logs.join("\n"),
      contentType: "text/plain",
    })
    const timer = setTimeout(() => void server?.forceStop(), 5_000)
    try {
      await server?.stop()
    } finally {
      clearTimeout(timer)
      await environment.cleanup()
    }
  }
})

test("model picker groups choices by vendor and keeps the selected model explicit", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const endpoint = createServer((request, response) => {
    response.writeHead(200, { "content-type": "application/json" })
    const ids = request.url?.startsWith("/kimi/")
      ? ["k3", "k3-256k"]
      : ["gpt-6-sol", "gpt-6-luna"]
    response.end(JSON.stringify({ data: ids.map((id) => ({ id })) }))
  })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  const address = endpoint.address()
  if (!address || typeof address === "string")
    throw new Error("Missing catalog endpoint")
  let server: ServerProcess | undefined
  try {
    await writeFile(
      join(environment.root, "home", "config.toml"),
      stringify({
        provider: "kimi-code",
        model: "k3",
        model_providers: {
          "kimi-account": {
            name: "Kimi account",
            service: "kimi-code",
            authentication: "none",
            base_url: `http://127.0.0.1:${address.port}/kimi`,
            api_backend: "messages",
            models: [
              {
                id: "k3",
                displayName: "K3",
                efforts: ["low", "max"],
                defaultEffort: "max",
              },
              { id: "k3-256k", displayName: "K3-256k" },
            ],
          },
          "openai-account": {
            name: "OpenAI account",
            service: "openai",
            authentication: "none",
            base_url: `http://127.0.0.1:${address.port}/openai/v1`,
            api_backend: "chat_completions",
            models: [
              { id: "gpt-6-sol", displayName: "GPT-6 Sol" },
              { id: "gpt-6-luna", displayName: "GPT-6 Luna" },
            ],
          },
        },
      }),
    )
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        YAKITORI_PROVIDER: "kimi-account",
        YAKITORI_MODEL: "k3",
        YAKITORI_GUI_DIR: resolve("dist/gui"),
      },
    })
    await page.goto(server.url)
    const selector = page.getByRole("button", {
      name: "Select model and effort",
    })
    await expect(selector).toContainText("K3")
    await selector.click()
    await page
      .getByRole("button", { name: "Select model", exact: true })
      .click()
    const kimi = page.getByRole("group", { name: "Kimi Code", exact: true })
    const openai = page.getByRole("group", { name: "OpenAI", exact: true })
    await expect(
      kimi.getByRole("button", { name: "K3", exact: true }),
    ).toHaveAttribute("aria-pressed", "true")
    await expect(
      kimi.getByRole("button", { name: "K3-256k", exact: true }),
    ).toBeVisible()
    await expect(
      openai.getByRole("button", { name: "GPT-6 Sol", exact: true }),
    ).toBeVisible()
    await expect(page.getByRole("button", { name: /^Default/ })).toHaveCount(0)
    for (const group of [kimi, openai]) {
      await expect(group.locator(".provider-logo")).toBeVisible()
      await expect(group.locator(".provider-logo > span")).not.toHaveCSS(
        "mask-image",
        "none",
      )
    }
    await page.screenshot({
      path: testInfo.outputPath("model-groups.png"),
      animations: "disabled",
    })
    await page.setViewportSize({ width: 560, height: 720 })
    const bounds = await page.locator("[data-model-picker]").boundingBox()
    if (!bounds) throw new Error("Missing model picker")
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(560)
    await openai
      .getByRole("button", { name: "GPT-6 Luna", exact: true })
      .click()
    await expect(selector).toHaveText("GPT-6 Luna")
    await selector.click()
    await expect(
      openai.getByRole("button", { name: "GPT-6 Luna", exact: true }),
    ).toHaveAttribute("aria-pressed", "true")
    await expect(
      kimi.getByRole("button", { name: "K3", exact: true }),
    ).toHaveAttribute("aria-pressed", "false")
    await page.screenshot({
      path: testInfo.outputPath("model-groups-narrow.png"),
      animations: "disabled",
    })
    await selector.click()
    await expect(selector).toHaveAttribute("aria-expanded", "false")
    await expect(page.locator("[data-model-picker]")).toHaveCount(0)
    await selector.click()
    await expect(selector).toHaveAttribute("aria-expanded", "true")
  } finally {
    await server?.stop()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve) => endpoint.close(() => resolve()))
    await environment.cleanup()
  }
})

test("model preview prevents mixed-provider effort and image combinations before routing the turn", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const requests: {
    path: string | undefined
    body: Record<string, unknown>
  }[] = []
  const endpoint = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          data: [
            {
              id: request.url?.startsWith("/vision/")
                ? "vision-upstream"
                : "text-upstream",
            },
          ],
        }),
      )
      return
    }
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
      body += chunk
    })
    request.on("end", () => {
      requests.push({
        path: request.url,
        body: JSON.parse(body) as Record<string, unknown>,
      })
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(
        `data: ${JSON.stringify({
          id: "preview-response",
          object: "chat.completion.chunk",
          created: 1,
          model: "vision-upstream",
          choices: [
            {
              index: 0,
              delta: { content: "Routed through vision." },
              finish_reason: null,
            },
          ],
        })}\n\ndata: ${JSON.stringify({
          id: "preview-response",
          object: "chat.completion.chunk",
          created: 1,
          model: "vision-upstream",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\ndata: [DONE]\n\n`,
      )
    })
  })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  const address = endpoint.address()
  if (!address || typeof address === "string")
    throw new Error("Missing preview endpoint")
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    client = createAppRpcClient({ apiBase: server.url })
    for (const kind of ["text", "vision"] as const) {
      await client.request("provider/configuration/write", {
        id: `${kind}-account`,
        configuration: {
          name: `${kind} account`,
          authentication: "none",
          wireApi: "openai_chat_completions",
          baseURL: `http://127.0.0.1:${address.port}/${kind}/v1`,
          models: [
            {
              id: `${kind}-upstream`,
              displayName: "Shared Coder",
              identity: { namespace: "shared-vendor", model: "shared-coder" },
              inputModalities: kind === "text" ? ["text"] : ["text", "image"],
              imageDetailModes: kind === "text" ? [] : ["high"],
              efforts: kind === "text" ? ["low"] : ["high"],
              defaultEffort: kind === "text" ? "low" : "high",
              contextWindowTokens: kind === "text" ? 64_000 : 128_000,
            },
          ],
        },
      })
    }
    const selection = {
      provider: "shared-vendor",
      model: "shared-coder",
      effort: "high",
    }
    const rejected = await client.request("model/preview", {
      selection: { ...selection, effort: "low" },
      requirements: { inputModalities: ["image"] },
    })
    expect(rejected.available).toBe(false)
    expect(rejected.rejections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          accountId: "text-account",
          code: "unsupported_modality",
        }),
        expect.objectContaining({
          accountId: "vision-account",
          code: "unsupported_effort",
        }),
      ]),
    )
    const preview = await client.request("model/preview", {
      selection,
      requirements: { inputModalities: ["image"] },
    })
    expect(preview).toMatchObject({
      available: true,
      target: {
        provider: "vision-account",
        model: "vision-upstream",
        effort: "high",
      },
      efforts: ["high"],
      inputModalities: ["text", "image"],
    })
    await client.request("userPreference/write", selection)
    await page.goto(server.url)
    const selector = page.getByRole("button", {
      name: "Select model and effort",
    })
    await expect(selector).toHaveText("Shared CoderHigh")
    await selector.click()
    await expect(
      page.getByRole("button", { name: "low", exact: true }),
    ).toBeVisible()
    await page.keyboard.press("Escape")
    const imageBytes = await readFile(
      join(environment.root, "workspace", "smoke.png"),
    )
    const imported = await server.request({
      type: "import_attachment_bytes",
      rolloutId: "draft_preview_smoke",
      ownerId: "preview_smoke",
      items: [{ name: "preview.png", data: imageBytes }],
    })
    const image = imported.ok ? imported.attachments?.[0] : undefined
    if (image?.mediaType !== "image/png")
      throw new Error("Preview image import failed")
    // The browser exercises the actual composer and owned attachment assets;
    // only the Electron preload import response is supplied by this fixture.
    await page.evaluate(
      (image) => {
        Object.defineProperty(window, "yakitoriDesktop", {
          configurable: true,
          value: {
            importAttachmentFiles: async () => [image],
            discardDraftAttachments: async () => {},
          },
        })
      },
      { ...image, detail: "original" },
    )
    const editor = page.getByRole("textbox", { name: "Message the Mate" })
    await editor.fill("Inspect the attached preview image.")
    await editor.evaluate((node, base64) => {
      const bytes = Uint8Array.from(atob(base64), (character) =>
        character.charCodeAt(0),
      )
      const clipboardData = new DataTransfer()
      clipboardData.items.add(
        new File([bytes], "preview.png", { type: "image/png" }),
      )
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        }),
      )
    }, imageBytes.toString("base64"))
    await expect(
      page.getByRole("button", { name: "Preview preview.png", exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeEnabled()
    await expect(
      page.getByRole("button", { name: /detail for preview.png/ }),
    ).toHaveCount(0)
    await selector.click()
    await expect(
      page.getByRole("button", { name: "high", exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "low", exact: true }),
    ).toHaveCount(0)
    await page.screenshot({
      path: testInfo.outputPath("model-preview-image-effort.png"),
      animations: "disabled",
    })
    await page.keyboard.press("Escape")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page
        .getByRole("main")
        .getByText("Routed through vision.", { exact: true }),
    ).toBeVisible()
    const sent = requests.find(({ body }) =>
      JSON.stringify(body.messages).includes("data:image/png"),
    )
    expect(sent).toMatchObject({
      path: "/vision/v1/chat/completions",
      body: { model: "vision-upstream", reasoning_effort: "high" },
    })
    expect(requests.some(({ path }) => path?.startsWith("/text/"))).toBe(false)
  } finally {
    client?.close()
    await server?.stop()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve) => endpoint.close(() => resolve()))
    await environment.cleanup()
  }
})

test("RPC traffic shows real calls and copies a private AI summary from settings", async ({
  page,
  context,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await context.grantPermissions(["clipboard-read", "clipboard-write"], {
      origin: server.url,
    })
    await page.goto(server.url)
    await runFauxTurn(page)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "RPC traffic", exact: true }).click()
    const dashboard = page.getByRole("region", {
      name: "RPC traffic dashboard",
    })
    const copy = dashboard.getByRole("button", { name: "Copy for AI" })
    await expect(copy).toBeEnabled()
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      expect(
        await dashboard.evaluate(
          (region) => region.scrollWidth <= region.clientWidth,
        ),
      ).toBe(true)
      await page.screenshot({
        path: testInfo.outputPath(`rpc-traffic-${width}.png`),
      })
    }
    await copy.click()
    const clipboard = () => page.evaluate(() => navigator.clipboard.readText())
    await expect.poll(clipboard).toContain('"totals"')
    const text = await clipboard()
    const report = JSON.parse(text) as { totals: { requests: number } }
    expect(report.totals.requests).toBeGreaterThan(0)
    expect(report).not.toHaveProperty("process")
    expect(text).not.toContain("Check the CI smoke flow.")
    expect(text).not.toContain("Hello from faux.")
    expect(text).not.toContain("server/diagnostics")
    expect(text).not.toContain(server.url)
    await dashboard
      .getByRole("button", { name: "Copy diagnostics command" })
      .click()
    await expect
      .poll(clipboard)
      .toBe(`pnpm --silent rpc:stats '${new URL(server.url).origin}' --summary`)
    const methods = dashboard.getByRole("region", { name: "RPC methods" })
    const showAll = methods.getByRole("button", { name: "Show all" })
    if (await showAll.isVisible()) await showAll.click()
    await methods.getByText("session/input", { exact: true }).click()
    await expect(
      methods.getByRole("term").filter({ hasText: "Mean wait" }),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("provider settings preserve settings navigation and restore chat panels", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const errors: string[] = []
  const logs: string[] = []
  let server: ServerProcess | undefined
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
      onStdout: (line) => logs.push(line),
      onStderr: (line) => logs.push(line),
    })
    await page.goto(server.url)
    const sidebar = page.locator(".sidebar-frame")
    await expect(sidebar).toHaveAttribute("data-open", "true")
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await expect(
      page.getByRole("complementary", { name: "Workspace", exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    const navigation = page.getByRole("complementary", {
      name: "Settings navigation",
    })
    await navigation
      .getByRole("button", { name: "Providers & accounts", exact: true })
      .click()
    await expect(
      page.getByText("No accounts connected yet.", { exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Add account", exact: true }).click()
    await expect(
      page.getByText("Use your ChatGPT plan", { exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Back to app", exact: true }),
    ).toHaveCount(1)
    await expect(sidebar).toBeHidden()
    await expect(page.locator(".workspace-frame")).toBeHidden()
    await expect(
      page.getByRole("button", { name: "Show workspace", exact: true }),
    ).toBeHidden()
    await page.keyboard.press("ControlOrMeta+b")
    await page.keyboard.press("ControlOrMeta+Shift+b")
    for (const width of [1280, 800, 480]) {
      await page.setViewportSize({ width, height: 800 })
      await expect(navigation).toBeVisible()
      await expect(
        navigation.getByRole("button", {
          name: "Providers & accounts",
          exact: true,
        }),
      ).toHaveAttribute("aria-current", "page")
      await expect(page.getByRole("tab")).toHaveCount(0)
      await expect(
        page.getByRole("button", { name: "ChatGPT", exact: true }),
      ).toBeVisible()
      const bounds = await page.evaluate(() => ({
        width: document.documentElement.clientWidth,
        content: document.documentElement.scrollWidth,
      }))
      expect(bounds.content).toBeLessThanOrEqual(bounds.width)
      await page.screenshot({
        path: testInfo.outputPath(`provider-navigation-${width}.png`),
        fullPage: true,
      })
    }
    await navigation
      .getByRole("button", { name: "General", exact: true })
      .click()
    await navigation
      .getByRole("button", { name: "Providers & accounts", exact: true })
      .click()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.getByRole("button", { name: "Back to app", exact: true }).click()
    await expect(navigation).toHaveCount(0)
    await expect(sidebar).toHaveAttribute("data-open", "true")
    await expect(sidebar).toBeVisible()
    await expect(
      page.getByRole("complementary", { name: "Workspace", exact: true }),
    ).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    await testInfo.attach("server.log", {
      body: logs.join("\n"),
      contentType: "text/plain",
    })
    const timer = setTimeout(() => void server?.forceStop(), 5_000)
    try {
      await server?.stop()
    } finally {
      clearTimeout(timer)
      await environment.cleanup()
    }
  }
})

test("runtime settings persist subagent model selection to disk", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let client: ReturnType<typeof createAppRpcClient> | undefined
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    client = createAppRpcClient({ apiBase: server.url })
    await page.goto(server.url)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Runtime", exact: true }).click()
    const control = page.getByRole("switch", {
      name: "Subagent model selection",
    })
    await expect(page.getByRole("switch", { name: "X search" })).toBeDisabled()
    await expect(control).not.toBeChecked()
    await control.click()
    await expect
      .poll(
        async () =>
          (await client?.request("config/read", {}))?.configuration.agents
            ?.exposeModelOverrides,
      )
      .toBe(true)
    const snapshot = await client.request("config/read", {})
    const user = snapshot.layers.find((layer) => layer.source === "user")
    if (user === undefined) throw new Error("User configuration is missing.")
    expect(parse(await readFile(user.path, "utf8")).agents).toEqual({
      expose_model_overrides: true,
    })
    await page.reload()
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Runtime", exact: true }).click()
    await expect(control).toBeChecked()
    await page.screenshot({ path: testInfo.outputPath("runtime-settings.png") })
    expect(errors).toEqual([])
  } finally {
    client?.close()
    try {
      await server?.stop()
    } finally {
      await environment.cleanup()
    }
  }
})

test("built GUI sends a turn and restores its transcript after reload", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const errors: string[] = []
  const logs: string[] = []
  let server: ServerProcess | undefined
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
      onStdout: (line) => logs.push(line),
      onStderr: (line) => logs.push(line),
    })
    await page.goto(server.url)
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await page.getByRole("button", { name: "Computer", exact: true }).click()
    const connectComputer = page.getByRole("button", {
      name: "Connect computer",
      exact: true,
    })
    if (process.platform === "darwin")
      await expect(connectComputer).toBeEnabled()
    else await expect(connectComputer).toBeDisabled()
    await runFauxTurn(page)
    await page.reload()
    await expect(
      page.getByRole("main").getByText("Check the CI smoke flow.", {
        exact: true,
      }),
    ).toBeVisible()
    await expect(
      page.getByRole("main").getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await runBudgetedGoal(page)
    const imported = await server.request({
      type: "import_attachment_bytes",
      rolloutId: "draft_browser_pdf",
      ownerId: "pdf_smoke",
      items: [{ name: "ordered-smoke.pdf", data: smokePdfBytes }],
    })
    const pdf = imported.ok ? imported.attachments?.[0] : undefined
    if (pdf?.mediaType !== "application/pdf")
      throw new Error("Browser PDF fixture import failed")
    await runProviderFlow(page, testInfo, pdf)
    expect(errors).toEqual([])
  } finally {
    try {
      await testInfo.attach("server.log", {
        body: logs.join("\n"),
        contentType: "text/plain",
      })
    } finally {
      // Failed assertions or diagnostics must not strand the owned sidecar.
      const timer = setTimeout(() => void server?.forceStop(), 5_000)
      try {
        await server?.stop()
      } finally {
        clearTimeout(timer)
        await environment.cleanup()
      }
    }
  }
})

test("external engines render observed activity and permissions through reloads", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await runExternalEngineFlow(page)
    await page
      .getByRole("button", { name: "Search sessions", exact: true })
      .click()
    const search = page.getByRole("dialog", { name: "Search sessions" })
    await search
      .getByRole("textbox", { name: "Search sessions" })
      .fill("The ACP fixture is ready.")
    await search
      .getByRole("button", { name: /The ACP fixture is ready/ })
      .click()
    await expect(search).toHaveCount(0)
    await expect(
      page
        .getByRole("region", { name: "Engine conversation" })
        .getByText("The ACP fixture is ready.", { exact: true }),
    ).toBeVisible()
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("ACP negotiates image and quote input, configuration and available commands", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  const start = (port: string) =>
    spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: {
        ...environment.env,
        PORT: port,
        YAKITORI_GUI_DIR: resolve("dist/gui"),
        YAKITORI_ACP_ENGINES: JSON.stringify([
          {
            id: "config-acp",
            label: "Configured ACP",
            command: process.execPath,
            args: [resolve("test/fixtures/acp/agent.mjs"), "config"],
          },
        ]),
      },
    })
  try {
    server = await start("0")
    await page.goto(server.url)
    await page.getByRole("combobox", { name: "New session engine" }).click()
    await page
      .getByRole("option", { name: "Configured ACP", exact: true })
      .click()
    const composer = page.getByRole("textbox", { name: "Message the Mate" })
    await composer.fill("Check the image")
    await page.getByRole("button", { name: "Add context" }).click()
    const chooser = page.waitForEvent("filechooser")
    await page.getByRole("option", { name: "Add images or PDFs" }).click()
    await (await chooser).setFiles(
      join(environment.root, "workspace", "smoke.png"),
    )
    await expect(
      page.getByRole("button", { name: "Preview smoke.png", exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Send", exact: true }).click()
    const transcript = page.getByRole("region", { name: "Engine conversation" })
    const imageReply = transcript.getByText("Engine received the image.", {
      exact: true,
    })
    await expect(imageReply).toBeVisible()
    await imageReply.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    })
    await page.getByRole("button", { name: "Add to chat", exact: true }).click()
    await composer.fill("Use the quote")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    const quoted = page.getByRole("region", { name: "Message sources" })
    const quoteReply = transcript.getByText("Engine received the quote.", {
      exact: true,
    })
    await expect(quoteReply).toBeVisible()
    await quoted.getByRole("button", { name: "1 annotation" }).click()
    await expect(
      page.getByRole("dialog", { name: "Annotations" }),
    ).toContainText("Engine received the image.")
    const control = page.getByRole("button", {
      name: "Engine settings",
      exact: true,
    })
    await control.click()
    const effort = page.getByRole("slider", { name: "Reasoning effort" })
    await expect(effort).toHaveAttribute("aria-valuetext", "Fast")
    await effort.press("ArrowRight")
    await expect(control).toContainText("Deep")
    await effort.press("Escape")
    await expect(effort).toBeHidden()
    await composer.fill("/")
    await expect(
      page.getByRole("option", { name: /Show engine status/ }),
    ).toBeVisible()
    const port = new URL(server.url).port
    await server.stop()
    server = await start(port)
    await page.reload()
    await expect(quoteReply).toBeVisible()
    await quoted.getByRole("button", { name: "1 annotation" }).click()
    await expect(
      page.getByRole("dialog", { name: "Annotations" }),
    ).toContainText("Engine received the image.")
    const image = page.getByRole("img", { name: "smoke.png", exact: true })
    await expect(image).toBeVisible()
    await expect
      .poll(() =>
        image.evaluate((node) => (node as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0)
    await expect(control).toContainText("Deep")
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("an ACP side command sends to its own conversation and reopens from its parent", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await page.getByRole("combobox", { name: "New session engine" }).click()
    await page.getByRole("option", { name: "Smoke ACP", exact: true }).click()
    const main = page.getByRole("textbox", { name: "Message the Mate" })
    await main.fill("Parent question")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByRole("region", { name: "Response", exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("button", { name: "Interrupt", exact: true }),
    ).toHaveCount(0)
    await main.fill("/side permission")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    const side = page.locator("[data-side-chat-id]")
    const messages = side.getByRole("region", { name: "Side chat messages" })
    const allow = messages.getByRole("button", {
      name: "Allow this",
      exact: true,
    })
    await expect(allow).toBeInViewport()
    await side.screenshot({
      path: testInfo.outputPath("side-approval.png"),
      animations: "disabled",
    })
    await allow.click()
    await expect(
      side.getByRole("region", { name: "Response", exact: true }),
    ).toContainText("opaque:allow/once")
    await side
      .getByRole("button", { name: "Show inherited conversation" })
      .click()
    await expect(side.getByText(/Parent question/)).toBeVisible()
    await page
      .getByRole("button", { name: /^Close (Side chat|permission)$/i })
      .click()
    await expect(
      page.getByRole("complementary", { name: "Workspace", exact: true }),
    ).toBeHidden()
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    const history = page.getByRole("region", { name: "Side chat history" })
    await history
      .getByRole("button", { name: "permission", exact: true })
      .click()
    await expect(
      side.getByRole("region", { name: "Response", exact: true }),
    ).toContainText("opaque:allow/once")
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})

test("sending a side chat quote clears its source marker and keeps the sent annotation", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await runFauxTurn(page)
    const source = page
      .getByRole("main")
      .getByText("Hello from faux.", { exact: true })
    await source.evaluate((element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    })
    await page.getByRole("button", { name: "Ask in side chat" }).click()

    const marker = page.getByRole("button", { name: /^Open excerpt 1 in / })
    await expect(marker).toBeVisible()
    const side = page.locator("[data-side-chat-id]")
    await side
      .getByRole("textbox", { name: "Message side chat" })
      .fill("Explain the quoted passage")
    await side.getByRole("button", { name: "Send side chat message" }).click()
    await expect(
      side.getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    const sources = side.getByRole("region", { name: "Message sources" })
    await sources.getByRole("button", { name: "1 annotation" }).click()
    await expect(
      page.getByRole("dialog", { name: "Annotations" }),
    ).toContainText("Hello from faux.")
    await expect(marker).toHaveCount(0)
  } finally {
    try {
      await server?.stop()
    } finally {
      await environment.cleanup()
    }
  }
})

test("side chat deletion can be cancelled from a tab and confirmed from history", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  const server = await spawnServerProcess({
    command: process.execPath,
    args: [resolve("src/server/start.ts")],
    cwd: environment.root,
    env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
  })
  try {
    await page.goto(server.url)
    await runFauxTurn(page)
    const open = page.getByRole("button", {
      name: "Show workspace",
      exact: true,
    })
    await open.click()
    await page.getByRole("button", { name: "Side chat", exact: true }).click()
    const side = page.locator("[data-side-chat-id]")
    await side
      .getByRole("textbox", { name: "Message side chat" })
      .fill("A private question")
    await side.getByRole("button", { name: "Send side chat message" }).click()
    await expect(
      side.getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("tablist", { name: "Workspace views" })
      .getByRole("tab", { selected: true })
      .click({ button: "right" })
    await page.getByRole("menuitem", { name: "Delete", exact: true }).click()
    const dialog = page.getByRole("dialog", { name: "Delete side chat?" })
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await expect(
      side.getByText("A private question", { exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Close Side chat", exact: true })
      .click()
    await open.click()
    const history = page.getByRole("region", { name: "Side chat history" })
    await history.getByRole("button", { name: "Delete" }).click()
    await dialog.getByRole("button", { name: "Delete", exact: true }).click()
    await expect(history).toHaveCount(0)
    await page.reload()
    await expect(
      page.getByRole("main").getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await expect(history).toHaveCount(0)
  } finally {
    await server.stop()
    await environment.cleanup()
  }
})

test("side chat history survives closing, reopening and promotion", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const logs: string[] = []
  const errors: string[] = []
  let server: ServerProcess | undefined
  page.on("pageerror", (error) => errors.push(error.message))
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
      onStdout: (line) => logs.push(line),
      onStderr: (line) => logs.push(line),
    })
    await page.goto(server.url)
    await runFauxTurn(page)
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await page.getByRole("button", { name: "Side chat", exact: true }).click()
    const side = page.locator("[data-side-chat-id]")
    await side
      .getByRole("textbox", { name: "Message side chat" })
      .fill("Explain the response")
    await side.getByRole("button", { name: "Send side chat message" }).click()
    const sideResponse = side.getByText("Hello from faux.", { exact: true })
    await expect(sideResponse).toBeVisible()
    await expect(side.getByText("Responding…", { exact: true })).toHaveCount(0)
    await expect(side.locator(".message-bubble")).toHaveText(
      "Explain the response",
    )
    await expect(
      side.getByRole("region", { name: "Response", exact: true }),
    ).toBeVisible()
    await expect(
      side.getByRole("button", { name: "Copy response", exact: true }),
    ).toBeVisible()
    await expect(
      side.getByRole("button", { name: "Edit & resubmit" }),
    ).toHaveCount(1)
    const source = sideResponse.locator(
      "xpath=ancestor::*[@data-context-session-id][1]",
    )
    const sideSession = await source.getAttribute("data-context-session-id")
    expect(sideSession).toBeTruthy()
    const mainSource = page
      .getByRole("main")
      .locator("[data-context-session-id]")
      .first()
    expect(sideSession).not.toBe(
      await mainSource.getAttribute("data-context-session-id"),
    )
    await side
      .getByRole("button", { name: "Show inherited conversation" })
      .click()
    await expect(
      side.getByText("Hello from faux.", { exact: true }),
    ).toHaveCount(2)
    await expect(
      side.getByRole("button", { name: "Edit & resubmit" }),
    ).toHaveCount(1)
    await page
      .getByRole("button", { name: "Close Side chat", exact: true })
      .click()
    await expect(side).toHaveCount(0)
    await expect(
      page.getByRole("complementary", { name: "Workspace", exact: true }),
    ).toBeHidden()
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    const history = page.getByRole("region", { name: "Side chat history" })
    await history
      .getByRole("button", { name: "Side chat", exact: true })
      .click()
    await expect(
      side.getByText("Hello from faux.", { exact: true }),
    ).toHaveCount(2)
    await side
      .getByRole("button", { name: "Hide inherited conversation" })
      .click()
    await expect(
      side.getByText("Hello from faux.", { exact: true }),
    ).toHaveCount(1)
    await page
      .getByRole("tablist", { name: "Workspace views" })
      .getByRole("tab", { selected: true })
      .click({ button: "right" })
    await page
      .getByRole("menuitem", { name: "Move to main conversations" })
      .click()
    await expect(
      page.getByRole("complementary", { name: "Workspace", exact: true }),
    ).toBeHidden()
    await expect(
      page
        .getByRole("main")
        .getByRole("paragraph")
        .filter({ hasText: "Explain the response" }),
    ).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    try {
      await testInfo.attach("side-chat-server.log", {
        body: logs.join("\n"),
        contentType: "text/plain",
      })
    } finally {
      const timer = setTimeout(() => void server?.forceStop(), 5_000)
      try {
        await server?.stop()
      } finally {
        clearTimeout(timer)
        await environment.cleanup()
      }
    }
  }
})

test("reconnect confirms a lost input acknowledgement without resending or clearing a later draft", async ({
  page,
}, testInfo) => {
  const environment = await createSmokeEnvironment()
  const logs: string[] = []
  const errors: string[] = []
  let server: ServerProcess | undefined
  let sentId: number | undefined
  let sends = 0
  let disconnected = false
  let release: (() => void) | undefined
  const replayReady = new Promise<void>((resolve) => {
    release = resolve
  })
  page.on("pageerror", (error) => errors.push(error.message))
  await page.routeWebSocket("**/rpc", (socket) => {
    const peer: WebSocketRoute = socket.connectToServer()
    const reconnecting = disconnected
    socket.onMessage((message) => {
      if (typeof message === "string") {
        const frame = JSON.parse(message) as { id?: number; method?: string }
        if (frame.method === "session/input") {
          sends += 1
          sentId = frame.id
        }
      }
      peer.send(message)
    })
    peer.onMessage(async (message) => {
      if (reconnecting) await replayReady
      if (
        !reconnecting &&
        sentId !== undefined &&
        typeof message === "string"
      ) {
        const frame = JSON.parse(message) as { id?: number; method?: string }
        // The server accepts the real input. Drop only this connection's
        // acknowledgement and deliveries; the next connection replays storage.
        if (frame.id === sentId) {
          disconnected = true
          await socket.close({ code: 1012, reason: "Lost acknowledgement" })
          await peer.close()
          return
        }
        if (frame.method !== undefined) return
      }
      socket.send(message)
    })
  })
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
      onStdout: (line) => logs.push(line),
      onStderr: (line) => logs.push(line),
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "New session", exact: true }).click()
    const composer = page.getByRole("textbox", { name: "Message the Mate" })
    await composer.fill("An accepted input with a lost reply.")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByText(
        "Delivery is unconfirmed. The message hasn’t been resent.",
        { exact: true },
      ),
    ).toBeVisible()
    await expect(composer).toHaveText("An accepted input with a lost reply.")
    await page.getByRole("button", { name: "Dismiss reminder" }).click()
    await expect(
      page.getByRole("button", { name: "Dismiss reminder" }),
    ).toHaveCount(0)
    await expect(composer).toHaveText("An accepted input with a lost reply.")
    await composer.fill("A later draft must survive reconnect.")
    release?.()
    await expect(
      page.getByRole("main").getByText("Hello from faux.", { exact: true }),
    ).toBeVisible()
    await expect(
      page
        .getByRole("main")
        .getByText("An accepted input with a lost reply.", { exact: true }),
    ).toHaveCount(1)
    await expect(composer).toHaveText("A later draft must survive reconnect.")
    await expect(
      page.getByText(
        "Delivery is unconfirmed. The message hasn’t been resent.",
        { exact: true },
      ),
    ).toHaveCount(0)
    expect(sends).toBe(1)
    expect(errors).toEqual([])
  } finally {
    release?.()
    try {
      await testInfo.attach("server.log", {
        body: logs.join("\n"),
        contentType: "text/plain",
      })
    } finally {
      const timer = setTimeout(() => void server?.forceStop(), 5_000)
      try {
        await server?.stop()
      } finally {
        clearTimeout(timer)
        await environment.cleanup()
      }
    }
  }
})

test("window history restores sessions and drafts without creating duplicate conversations", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let creations = 0
  page.on("websocket", (socket) =>
    socket.on("framesent", (frame) => {
      const message: unknown = JSON.parse(String(frame.payload))
      if (
        typeof message === "object" &&
        message !== null &&
        "method" in message &&
        message.method === "session/create"
      )
        creations += 1
    }),
  )
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await enableDeveloperTools(page)
    const project = page.getByRole("button", { name: "New session project" })
    await expect(project).not.toHaveText("No project")
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await expect(project).toBeEnabled()
    const client = createAppRpcClient({ apiBase: server.url })
    expect((await client.request("workbench/list", {})).sessions).toHaveLength(
      0,
    )
    expect(creations).toBe(0)
    await runFauxTurn(page)
    expect((await client.request("workbench/list", {})).sessions).toHaveLength(
      1,
    )
    await expect(
      page.locator(
        '.sidebar-session [data-sidebar-drag="session"][aria-current="true"]',
      ),
    ).toBeVisible()
    const composer = page.getByRole("textbox", { name: "Message the Mate" })
    const reply = page.getByText("Hello from faux.", { exact: true })
    await composer.fill("Keep the first unfinished draft")
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await page.getByRole("button", { name: "Project files", exact: true }).click()
    await page
      .getByRole("button", { name: "Expand workspace", exact: true })
      .click()
    const workspace = page.getByRole("complementary", {
      name: "Workspace",
      exact: true,
    })
    const files = page.getByRole("tab", { name: "Files", exact: true })
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await expect(project).toBeEnabled()
    // The local draft workspace has its own layout.
    await expect(workspace).toBeHidden()
    await page
      .getByRole("button", { name: "Show workspace", exact: true })
      .click()
    await expect(workspace).toHaveAttribute("data-expanded", "false")
    await page
      .getByRole("button", { name: "Hide workspace", exact: true })
      .click()
    await composer.fill("Keep the second unfinished draft")
    const back = page.getByRole("button", { name: "Go back", exact: true })
    const forward = page.getByRole("button", {
      name: "Go forward",
      exact: true,
    })
    await back.click()
    await expect(workspace).toHaveAttribute("data-expanded", "true")
    await expect(files).toHaveAttribute("aria-selected", "true")
    await page
      .getByRole("button", { name: "Restore workspace size", exact: true })
      .click()
    await expect(reply).toBeVisible()
    await expect(composer).toHaveText("Keep the first unfinished draft")
    await forward.click()
    await expect(reply).toHaveCount(0)
    await expect(composer).toHaveText("Keep the second unfinished draft")
    await expect(workspace).toBeHidden()
    await page.keyboard.press("ControlOrMeta+Shift+b")
    await expect(workspace).toBeVisible()
    await expect(workspace).toHaveAttribute("data-expanded", "false")
    await page.getByRole("button", { name: "Project files", exact: true }).click()
    await page.getByRole("button", { name: "Close Files", exact: true }).click()
    await expect(workspace).toBeHidden()
    await back.click()
    await expect(files).toHaveAttribute("aria-selected", "true")
    await forward.click()
    await expect(workspace).toBeHidden()
    expect(creations).toBe(1)
    expect((await client.request("workbench/list", {})).sessions).toHaveLength(
      1,
    )
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page
      .getByRole("button", { name: "Notifications", exact: true })
      .click()
    await back.click()
    await expect(
      page.getByRole("region", { name: "General settings", exact: true }),
    ).toBeVisible()
    await back.click()
    await expect(composer).toHaveText("Keep the second unfinished draft")
    await forward.click()
    await page.getByRole("button", { name: "Back to app", exact: true }).click()
    await expect(forward).toBeDisabled()
    // Global navigation must not consume editor selection/cursor shortcuts.
    await composer.focus()
    await page.keyboard.press("Alt+ArrowLeft")
    await expect(
      page.getByRole("region", { name: "General settings", exact: true }),
    ).toHaveCount(0)
    await back.focus()
    await page.keyboard.press("Alt+ArrowLeft")
    await expect(
      page.getByRole("region", { name: "General settings", exact: true }),
    ).toBeVisible()
    await page.keyboard.press("Alt+ArrowRight")
    await expect(composer).toHaveText("Keep the second unfinished draft")
    expect(creations).toBe(1)
  } finally {
    const timer = setTimeout(() => void server?.forceStop(), 5_000)
    try {
      await server?.stop()
    } finally {
      clearTimeout(timer)
      await environment.cleanup()
    }
  }
})

test("accepted input releases the composer while sidebar metadata is stalled", async ({
  page,
}) => {
  const environment = await createSmokeEnvironment()
  let server: ServerProcess | undefined
  let sends = 0
  let holdSidebar = false
  let heldReads = 0
  await page.routeWebSocket("**/rpc", (socket) => {
    const peer = socket.connectToServer()
    peer.onMessage((message) => socket.send(message))
    socket.onMessage((message) => {
      if (typeof message === "string") {
        const frame = JSON.parse(message) as { method?: string }
        if (
          frame.method === "session/input" ||
          frame.method === "session/input/steer"
        ) {
          sends += 1
          holdSidebar = true
        }
        if (holdSidebar && frame.method === "sidebar/read") {
          heldReads += 1
          return
        }
      }
      peer.send(message)
    })
  })
  try {
    server = await spawnServerProcess({
      command: process.execPath,
      args: [resolve("src/server/start.ts")],
      cwd: environment.root,
      env: { ...environment.env, YAKITORI_GUI_DIR: resolve("dist/gui") },
    })
    await page.goto(server.url)
    await page.getByRole("button", { name: "New session", exact: true }).click()
    const composer = page.getByRole("textbox", { name: "Message the Mate" })
    await composer.fill("First message")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect.poll(() => heldReads).toBeGreaterThan(0)
    await composer.fill("Second message")
    await expect(
      page.getByRole("button", { name: "Send", exact: true }),
    ).toBeEnabled()
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect.poll(() => sends).toBe(2)
  } finally {
    await server?.stop()
    await environment.cleanup()
  }
})
