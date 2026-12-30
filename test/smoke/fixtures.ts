import { once } from "node:events"
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, type Page, type TestInfo } from "@playwright/test"
import { createAppRpcClient } from "../../src/gui/lib/rpc-client.ts"
import type { PdfAttachment } from "../../src/kernel/events.ts"
import type { ProviderModelSettings } from "../../src/protocol/providers.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"

export async function createSmokeEnvironment(): Promise<
  Readonly<{
    root: string
    env: Readonly<Record<string, string>>
    cleanup(): Promise<void>
  }>
> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "yakitori-smoke-")))
  const home = join(root, "home")
  const workspace = join(root, "workspace")
  const bin = join(root, "bin")
  try {
    await Promise.all([mkdir(home), mkdir(workspace), mkdir(bin)])
    await writeFile(
      join(workspace, "smoke.png"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVQokWP4z8BAEmIY1cAwGkr/h2vSAACQ+f8BxdOlvwAAAABJRU5ErkJggg==",
        "base64",
      ),
    )
    // The subscription flow must never launch the developer's real CLI or
    // open an external browser. This owned process exposes a URL until canceled.
    await writeFile(
      join(bin, "codex"),
      `#!${process.execPath}\nconsole.log('Sign in: https://auth.openai.com/authorize?state=smoke');\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o700 },
    )
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
  const excluded = new Set([
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "XAI_API_KEY",
    "KIMI_API_KEY",
    "YAKITORI_MODEL",
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_RENDERER_URL",
  ])
  // Startup discovers CLI logins as well as API keys. Isolate both sources
  // so a real app launch still cannot use the developer's model accounts.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !excluded.has(entry[0]),
    ),
  )
  if (!process.env.CI) env.YAKITORI_TEST_BACKGROUND ??= "1"
  Object.assign(env, {
    PATH: `${bin}:${env.PATH ?? ""}`,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CODEX_HOME: join(home, ".codex"),
    GROK_CREDENTIALS: join(home, "grok-auth.json"),
    YAKITORI_HOME: home,
    YAKITORI_WORKSPACE: workspace,
    YAKITORI_PROVIDER: "faux",
    YAKITORI_FAUX_SCENARIO: "text",
    YAKITORI_APPROVAL_POLICY: "auto_file_tools",
    YAKITORI_ACP_ENGINES: JSON.stringify([
      {
        id: "smoke-acp",
        label: "Smoke ACP",
        command: process.execPath,
        args: [resolve("test/fixtures/acp/agent.mjs"), "resume"],
      },
    ]),
    HOST: "127.0.0.1",
    PORT: "0",
  })
  return {
    root,
    env,
    cleanup: () => rm(root, { recursive: true, force: true }),
  }
}

export async function enableDeveloperTools(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "General", exact: true }).click()
  const toggle = page.getByRole("switch", { name: "Developer tools" })
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(toggle).toBeChecked()
  await page.getByRole("button", { name: "Back to app" }).click()
}

export async function runFauxTurn(page: Page): Promise<void> {
  await page.getByRole("button", { name: "New session", exact: true }).click()
  const composer = page.getByRole("textbox", { name: "Message the Mate" })
  await composer.fill("Check the CI smoke flow.")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(
    page.getByRole("main").getByText("Hello from faux.", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Interrupt", exact: true }),
  ).toHaveCount(0)
}

export async function replaceInlineEditText(page: Page, text: string) {
  const editor = page.getByRole("textbox", {
    name: "Edit message",
    exact: true,
  })
  // Select through ProseMirror so replacement uses the editor's own selection.
  await editor.press("ControlOrMeta+a")
  await page.keyboard.insertText(text)
  await expect(editor).toHaveText(text)
}

export async function runConversationHistoryFlow(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const reads: string[] = []
    Object.assign(window, { smokeHistoryReads: reads })
    const send = WebSocket.prototype.send
    WebSocket.prototype.send = function (payload) {
      if (typeof payload !== "string") return send.call(this, payload)
      const frame = JSON.parse(payload) as {
        method?: string
        params?: { sessionId?: string; before?: number }
      }
      if (
        frame.method === "session/turns/list" &&
        frame.params?.sessionId !== undefined &&
        frame.params.before !== undefined
      )
        reads.push(
          JSON.stringify([frame.params.sessionId, frame.params.before]),
        )
      return send.call(this, payload)
    }
  })
  const historyReads = () =>
    page.evaluate(
      () =>
        (window as typeof window & { smokeHistoryReads?: string[] })
          .smokeHistoryReads ?? [],
    )
  await page.getByRole("button", { name: "New session", exact: true }).click()
  const latestPrompt = "Latest history prompt"
  const prompts = [
    "Earlier history needle for navigation",
    "Middle history prompt",
    "First recent history prompt",
    "Second recent history prompt",
    "Third recent history prompt",
    "Fourth recent history prompt",
    latestPrompt,
  ] as const
  const main = page.getByRole("main")
  const promptMessage = (prompt: string) =>
    main.locator('[data-context-kind="message"]').filter({ hasText: prompt })
  for (const [index, prompt] of prompts.entries()) {
    const content =
      prompt === latestPrompt
        ? `${prompt}\n${Array.from(
            { length: 24 },
            (_, row) => `History viewport row ${row + 1}`,
          ).join("\n")}`
        : prompt
    await page.getByRole("textbox", { name: "Message the Mate" }).fill(content)
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      main
        .getByText("Hello from faux.", { exact: true })
        .filter({ visible: true }),
    ).toHaveCount(index + 1)
    await expect(
      page.getByRole("button", { name: "Interrupt", exact: true }),
    ).toHaveCount(0)
  }
  const coldOpen = async () => {
    await page.reload()
    await page
      .locator('.sidebar-session [data-sidebar-drag="session"]')
      .first()
      .click()
    await expect(promptMessage(latestPrompt)).toBeVisible()
    await expect(promptMessage(prompts[2])).toHaveCount(1)
    await expect(promptMessage(prompts[0])).toHaveCount(0)
    await expect(promptMessage(prompts[1])).toHaveCount(0)
  }
  const scrollHistoryTo = (top: number) =>
    page
      .locator(".conversation-transcript-viewport")
      .evaluate((viewport, offset) => {
        viewport.scrollTop = offset
        viewport.dispatchEvent(new Event("scroll"))
      }, top)
  await coldOpen()
  // The preceding page is prepared before scrolling, but does not enter the
  // rendered transcript until the reader actually reaches the boundary.
  await scrollHistoryTo(100)
  await expect
    .poll(async () => (await historyReads()).length)
    .toBeGreaterThan(0)
  await expect(promptMessage(prompts[1])).toHaveCount(0)
  const readsBeforePrepend = (await historyReads()).length
  await scrollHistoryTo(0)
  await expect(promptMessage(prompts[1])).toHaveCount(1)
  await expect(promptMessage(prompts[0])).toHaveCount(1)
  // Once prepended, the next page may be prefetched; the cached page itself
  // must not be fetched a second time.
  const readsAfterPrepend = await historyReads()
  expect(readsAfterPrepend.length).toBeLessThanOrEqual(readsBeforePrepend + 1)
  expect(new Set(readsAfterPrepend).size).toBe(readsAfterPrepend.length)
  await coldOpen()
  await page.keyboard.press("ControlOrMeta+f")
  await page
    .getByRole("searchbox", { name: "Find in conversation" })
    .fill("Earlier history needle")
  const result = page.getByRole("dialog")
  await expect(result.locator("[data-find-current]")).toContainText(
    "Earlier history needle",
  )
  await expect(promptMessage(prompts[0])).toHaveCount(0)
  await result.getByRole("button", { name: "Later", exact: true }).click()
  await expect(result.getByText(prompts[1], { exact: true })).toBeVisible()
  await result.getByRole("button", { name: "Close", exact: true }).click()
  await expect(result).toHaveCount(0)
  await page.getByRole("button", { name: "Close find", exact: true }).click()
  await page
    .getByRole("button", { name: "Search sessions", exact: true })
    .click()
  await page
    .getByRole("textbox", { name: "Search sessions" })
    .fill("Earlier history needle")
  await page.getByRole("button", { name: /Earlier history needle/ }).click()
  await expect(result.locator("[data-find-current]")).toContainText(
    "Earlier history needle",
  )
}

export async function runIndependentSessionFlow(
  page: Page,
  testInfo: TestInfo,
): Promise<void> {
  const requests: {
    path: string | undefined
    body: Record<string, unknown>
  }[] = []
  const workerMayFinish = Promise.withResolvers<void>()
  let workerId: string | undefined
  let messageRequested = false
  const endpoint = createServer((request, response) => {
    if (request.method === "GET") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ data: [{ id: "shared" }] }))
      return
    }
    let body = ""
    request.setEncoding("utf8")
    request.on("data", (chunk: string) => {
      body += chunk
    })
    request.on("end", async () => {
      const sent = JSON.parse(body) as Record<string, unknown>
      requests.push({ path: request.url, body: sent })
      const worker = request.url?.startsWith("/worker/") === true
      const first =
        !worker &&
        !messageRequested &&
        Array.isArray(sent.tools) &&
        sent.tools.length > 0 &&
        JSON.stringify(sent.messages).includes(
          "Send a task to the independent worker",
        )
      if (first) messageRequested = true
      const delegated = JSON.stringify(sent.messages).includes(
        "Work in a fresh session",
      )
      if (worker && delegated) await workerMayFinish.promise
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(
        `data: ${JSON.stringify({
          id: `chatcmpl_${requests.length}`,
          object: "chat.completion.chunk",
          created: 1,
          model: "shared",
          choices: [
            {
              index: 0,
              delta: first
                ? {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "send_independent_task",
                        type: "function",
                        function: {
                          name: "use_tool",
                          arguments: JSON.stringify({
                            tool_name: "send_message_to_thread",
                            tool_input: {
                              thread_id: workerId,
                              message: "Work in a fresh session",
                            },
                          }),
                        },
                      },
                    ],
                  }
                : {
                    role: "assistant",
                    content: !Array.isArray(sent.tools)
                      ? JSON.stringify({ title: "Source task" })
                      : worker
                        ? delegated
                          ? "Independent worker result"
                          : "Worker ready"
                        : "Sent independent task",
                  },
              finish_reason: first ? "tool_calls" : "stop",
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
      )
    })
  })
  endpoint.listen(0, "127.0.0.1")
  await once(endpoint, "listening")
  const address = endpoint.address()
  if (address === null || typeof address === "string")
    throw new Error("Missing model endpoint")
  const client = createAppRpcClient({ apiBase: new URL(page.url()).origin })
  try {
    for (const name of ["source", "worker"] as const) {
      await client.request("provider/configuration/write", {
        id: `${name}-account`,
        configuration: {
          name: `${name} account`,
          authentication: "none",
          wireApi: "openai_chat_completions",
          baseURL: `http://127.0.0.1:${address.port}/${name}/v1`,
          models: [
            {
              id: "shared",
              identity: { namespace: `${name}-vendor`, model: "coder" },
              contextWindowTokens: name === "source" ? 1_000_000 : 128_000,
              maxContextWindowTokens: name === "source" ? 1_000_000 : 128_000,
              efforts: name === "source" ? ["high"] : ["low", "medium"],
              defaultEffort: name === "source" ? "high" : "low",
            },
          ],
        },
      })
    }
    // Initialize the recipient through the same user APIs as the app. A
    // subsequent agent message must use this session's own model and effort.
    const [project] = (await client.request("project/list", {})).projects
    if (!project) throw new Error("Missing smoke project")
    const { session } = await client.request("session/create", {
      title: "Independent worker",
      projectId: project.id,
    })
    workerId = session.id
    await client.request("session/input", {
      sessionId: session.id,
      requestId: "initialize-worker",
      content: {
        kind: "input",
        text: "Stand by",
        attachments: [],
        elements: [],
      },
      modelSelection: {
        provider: "worker-vendor",
        model: "coder",
        effort: "medium",
      },
    })
    await expect
      .poll(async () =>
        (await client.request("workbench/list", {})).sessions.some(
          (item) => item.id === workerId && (item.latestCompletionSeq ?? 0) > 0,
        ),
      )
      .toBe(true)
    await client.request("userPreference/write", {
      provider: "source-vendor",
      model: "coder",
      effort: "high",
    })
    await page.reload()
    await page
      .getByRole("button", { name: "New session in workspace", exact: true })
      .click()
    await page
      .getByRole("textbox", { name: "Message the Mate" })
      .fill("Send a task to the independent worker")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    const approval = page.getByRole("group", {
      name: /Send to another conversation/,
    })
    await expect(approval).toContainText(workerId)
    await expect(approval).toContainText("Work in a fresh session")
    const delegatedRequests = () =>
      requests.filter(
        (entry) =>
          entry.path?.startsWith("/worker/") &&
          JSON.stringify(entry.body.messages).includes(
            "Work in a fresh session",
          ),
      )
    expect(delegatedRequests()).toHaveLength(0)
    await approval.getByRole("button", { name: "Allow", exact: true }).click()
    await expect(
      page
        .getByRole("main")
        .getByText("Sent independent task", { exact: true }),
    ).toBeVisible()
    // Reload opens the most recently updated session. Finish the worker last
    // regardless of how quickly either provider or the store commits.
    await expect
      .poll(async () =>
        (await client.request("workbench/list", {})).sessions.some(
          (session) =>
            session.id !== workerId && (session.latestCompletionSeq ?? 0) > 0,
        ),
      )
      .toBe(true)
    workerMayFinish.resolve()
    await page
      .getByRole("button", { name: "Independent worker", exact: true })
      .click()
    await expect(
      page
        .getByRole("region", { name: "Response", exact: true })
        .getByText("Independent worker result", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("article", { name: "Agent message", exact: true }),
    ).toContainText("Work in a fresh session")
    const selector = page.getByRole("button", {
      name: "Select model and effort",
    })
    await expect(selector).toContainText("shared")
    const sessions = (await client.request("workbench/list", {})).sessions
    const child = sessions.find((session) => session.id === workerId)
    if (child === undefined || !("conversationId" in child))
      throw new Error("Independent session is missing")
    expect(child.conversationId).toBe(child.id)
    expect(
      (await client.request("session/read", { sessionId: child.id })).session
        .currentModel,
    ).toEqual({ provider: "worker-vendor", model: "coder", effort: "medium" })
    const workerRequests = delegatedRequests()
    expect(workerRequests).toHaveLength(1)
    expect(workerRequests[0]?.body).toMatchObject({
      model: "shared",
      reasoning_effort: "medium",
    })
    expect(JSON.stringify(workerRequests[0]?.body.messages)).not.toContain(
      "Send a task to the independent worker",
    )
    await page.reload()
    await expect(
      page
        .getByRole("region", { name: "Response", exact: true })
        .getByText("Independent worker result", { exact: true }),
    ).toBeVisible()
    await expect(
      page.getByRole("article", { name: "Agent message", exact: true }),
    ).toContainText("Work in a fresh session")
    await page.screenshot({
      path: testInfo.outputPath("independent-session.png"),
    })
  } finally {
    workerMayFinish.resolve()
    const requestsPath = testInfo.outputPath("independent-model-requests.json")
    await writeFile(requestsPath, JSON.stringify(requests, null, 2))
    await testInfo.attach("independent-session-model-requests", {
      path: requestsPath,
      contentType: "application/json",
    })
    client.close()
    endpoint.closeAllConnections()
    await new Promise<void>((resolve) => endpoint.close(() => resolve()))
  }
}

// A small explicit budget makes the real faux-provider loop stop deterministically.
// This traverses GUI -> RPC -> Session -> SQLite -> goal/changed notifications.
export async function runBudgetedGoal(page: Page): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Message the Mate" })
  await composer.fill("/goal")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Goal", exact: true })
    .fill("Verify the persistent goal runtime")
  await page
    .getByRole("spinbutton", { name: "Token budget (optional)" })
    .fill("1")
  await page.getByRole("button", { name: "Start goal", exact: true }).click()
  await expect(
    page
      .getByRole("region", { name: "Goal details" })
      .getByText("Goal limited", { exact: true }),
  ).toBeVisible()
  await expect(
    page
      .getByRole("region", { name: "Session goal" })
      .getByText("1,282 / 1 tokens", { exact: true }),
  ).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Interrupt", exact: true }),
  ).toHaveCount(0)
  await page.reload()
  await expect(page.getByText("Goal limited", { exact: true })).toBeVisible()
  await expect(
    page.getByText("Verify the persistent goal runtime", { exact: true }),
  ).toBeVisible()
  await page.getByRole("button", { name: "Edit goal", exact: true }).click()
  await page
    .getByRole("textbox", { name: "Goal", exact: true })
    .fill("Unsent edit")
  await page.getByRole("button", { name: "Clear goal", exact: true }).click()
  await expect(page.getByText("Goal limited", { exact: true })).toHaveCount(0)
  await expect(page.getByRole("tab", { name: "Goal" })).toHaveCount(0)
  await composer.fill("/goal")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(
    page.getByRole("textbox", { name: "Goal", exact: true }),
  ).toHaveValue("")
  await page.getByRole("button", { name: "Close Goal", exact: true }).click()
}

export const smokePdfBytes = pdfFixture(["Ordered PDF smoke original"])

// Two 64x36 VP9 keyframes, red then blue, one second each. No system codec
// install or timing-dependent screen recording is needed in CI.
export const smokeWebmBytes = Buffer.from(
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAH8EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggETTbuMU6uEHFO7a1OsggHU7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiECfQAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA5g4EBI+ODhDuaygDgkLCBQLqBJJqBAlWwhFW5gQESVMNn1HNz0WPAi2PFiAAAAAAAAAABZ8icRaOHRU5DT0RFUkSHj0xhdmMgbGlidnB4LXZwOWfIoUWjiERVUkFUSU9ORIeTMDA6MDA6MDIuMDAwMDAwMDAwAB9DtnXj54EAo6+BAACAgkmDQgAD8AI2ADgkHBhKAAAwYAAAE7//+HMQAAj////3FNv////+rHWAAKOtgQPogIJJg0IAA/ACNgA4JBwYSgAAMGAAAFhL//9/pwP/////Udgv///9XxIAHFO7a6O7j7OBALeK94EB8YIBbPCBA7uQs4ID6LeK94EB8YIBbPCBNA==",
  "base64",
)

// All model traffic stays on this local endpoint, including the connection test.
export async function runProviderFlow(
  page: Page,
  testInfo: TestInfo,
  browserPdf: PdfAttachment,
): Promise<void> {
  const requests: {
    method: string | undefined
    path: string | undefined
    authorization: string | undefined
    body: string
  }[] = []
  let catalogModels: {
    id: string
    input_modalities: string[]
    kind?: "image" | "video"
  }[] = [
    { id: "smoke-model", input_modalities: ["text", "image"] },
    { id: "extra-coding", input_modalities: ["text"] },
    { id: "image-generation", input_modalities: ["text"], kind: "image" },
    { id: "video-generation", input_modalities: ["text"], kind: "video" },
  ]
  let interruptedStreamClosed = false
  let approvedCommandResults = 0
  const endpoint = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          data: catalogModels,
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
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        body,
      })
      response.writeHead(200, { "content-type": "text/event-stream" })
      const completion = {
        id: `chatcmpl_smoke_${requests.length}`,
        object: "chat.completion.chunk",
        created: 1,
        model: "smoke-model",
      }
      const sent = JSON.parse(body) as {
        messages?: { role: string; content?: unknown; tool_call_id?: string }[]
      }
      const latestUser = sent.messages
        ?.filter((message) => message.role === "user")
        .at(-1)
      if (
        latestUser?.content === "Verify approval and interrupted streaming."
      ) {
        const commandResult = sent.messages?.find(
          (message) =>
            message.role === "tool" &&
            message.tool_call_id === "smoke_approval_command",
        )
        if (commandResult === undefined) {
          response.end(
            `data: ${JSON.stringify({
              ...completion,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    tool_calls: [
                      {
                        index: 0,
                        id: "smoke_approval_command",
                        type: "function",
                        function: {
                          name: "exec_command",
                          arguments: JSON.stringify({
                            cmd: "printf smoke-approved-command",
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            })}\n\ndata: [DONE]\n\n`,
          )
        } else {
          if (
            sent.messages?.some(
              (message) =>
                message.role === "system" &&
                typeof message.content === "string" &&
                message.content.includes("The previous turn was interrupted"),
            )
          ) {
            expect(
              sent.messages.filter(
                (message) =>
                  message.role === "user" &&
                  message.content ===
                    "Verify approval and interrupted streaming.",
              ),
            ).toHaveLength(1)
            expect(commandResult.content).toContain("smoke-approved-command")
            response.end(
              `data: ${JSON.stringify({ ...completion, choices: [{ index: 0, delta: { role: "assistant", content: "Resumed provider reply" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
            )
            return
          }
          approvedCommandResults += 1
          // The actual command result must cross the native engine and provider
          // boundary. Merely showing an approval fixture cannot satisfy this.
          if (
            typeof commandResult.content !== "string" ||
            !commandResult.content.includes("smoke-approved-command")
          ) {
            response.destroy(new Error("Approved command did not execute."))
            return
          }
          response.write(
            `data: ${JSON.stringify({
              ...completion,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: "assistant",
                    content: "Streaming after approved command",
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          )
          // Remain in flight until the user's Interrupt reaches the provider.
          response.on("close", () => {
            interruptedStreamClosed = true
          })
        }
        return
      }
      if (
        sent.messages?.some(
          (message) =>
            message.role === "user" &&
            message.content === "Verify the configured provider turn.",
        ) &&
        !sent.messages.some((message) => message.role === "tool")
      ) {
        response.write(
          `data: ${JSON.stringify({
            ...completion,
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "smoke_image",
                      type: "function",
                      function: {
                        name: "view_image",
                        arguments: JSON.stringify({ path: "smoke.png" }),
                      },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        )
        response.end(
          `data: ${JSON.stringify({ ...completion, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
        )
        return
      }
      response.write(
        `data: ${JSON.stringify({
          ...completion,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content:
                  latestUser?.content ===
                  "Verify a new turn after interruption."
                    ? "New turn provider reply"
                    : "Mock provider reply",
                annotations: [
                  {
                    type: "url_citation",
                    url_citation: {
                      title: "Provider source",
                      url: "https://example.org/source",
                      start_index: 0,
                      end_index: 4,
                    },
                  },
                  {
                    type: "url_citation",
                    url_citation: {
                      title: "Unavailable source",
                      url: "javascript:alert(1)",
                      start_index: 0,
                      end_index: 4,
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      )
      response.write(
        `data: ${JSON.stringify({ ...completion, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
      )
      response.write(
        `data: ${JSON.stringify({ ...completion, choices: [], usage: { prompt_tokens: 4, completion_tokens: 4, total_tokens: 8 } })}\n\n`,
      )
      response.end("data: [DONE]\n\n")
    })
  })
  try {
    endpoint.listen(0, "127.0.0.1")
    await once(endpoint, "listening")
    const address = endpoint.address()
    if (address === null || typeof address === "string")
      throw new Error("Provider mock TCP address is missing.")

    await openProviderSettings(page)
    await expect(
      page.getByRole("button", { name: "OpenAI", exact: true }),
    ).toBeVisible()
    const catalogPath = testInfo.outputPath("provider-catalog.png")
    await page.screenshot({ path: catalogPath, animations: "disabled" })
    await testInfo.attach("provider-catalog", {
      path: catalogPath,
      contentType: "image/png",
    })
    await page.getByRole("button", { name: "Codex CLI", exact: true }).click()
    const subscription = page.getByRole("dialog", {
      name: "Codex CLI",
      exact: true,
    })
    await expect(subscription.getByRole("status")).toHaveText(
      "Waiting for browser sign-in…",
    )
    await expect(
      subscription.getByRole("link", { name: "Open sign-in page ↗" }),
    ).toHaveAttribute("href", "https://auth.openai.com/authorize?state=smoke")
    await subscription
      .getByRole("button", { name: "Import existing account…" })
      .click()
    const accountImport = page.getByRole("dialog", {
      name: "Import Codex CLI account",
      exact: true,
    })
    await accountImport
      .getByRole("button", { name: "Use local CLI account" })
      .click()
    await expect(accountImport.getByRole("alert")).toContainText(
      "No ChatGPT account found",
    )
    const chooser = page.waitForEvent("filechooser")
    await accountImport.getByRole("button", { name: "Choose file…" }).click()
    await (await chooser).setFiles({
      name: "auth.json",
      mimeType: "application/json",
      buffer: Buffer.from('{"OPENAI_API_KEY":"smoke-key"}'),
    })
    await expect(
      accountImport.getByRole("textbox", { name: "Account JSON" }),
    ).toHaveValue('{"OPENAI_API_KEY":"smoke-key"}')
    await accountImport
      .getByRole("button", { name: "Import account", exact: true })
      .click()
    await expect(accountImport.getByRole("alert")).toContainText(
      "API keys belong under OpenAI",
    )
    await accountImport
      .getByRole("textbox", { name: "Account JSON" })
      .fill('"secret-that-must-not-be-echoed')
    await accountImport
      .getByRole("button", { name: "Import account", exact: true })
      .click()
    await expect(accountImport.getByRole("alert")).toHaveText(
      "The account file is invalid JSON.",
    )
    const importPath = testInfo.outputPath("provider-account-import.png")
    await page.screenshot({ path: importPath, animations: "disabled" })
    await testInfo.attach("provider-account-import", {
      path: importPath,
      contentType: "image/png",
    })
    await page.keyboard.press("Escape")
    await expect(accountImport).toHaveCount(0)
    await page.getByRole("button", { name: "OpenAI", exact: true }).click()
    const openAIEditor = page.getByRole("dialog", {
      name: "OpenAI",
      exact: true,
    })
    await openAIEditor.getByText("Advanced settings", { exact: true }).click()
    const warmup = openAIEditor.getByRole("checkbox", {
      name: "Prepare the next request while tools run",
    })
    await expect(warmup).not.toBeChecked()
    await expect(openAIEditor.getByText(/may incur API usage/)).toBeVisible()
    await warmup.check()
    await expect(warmup).toBeChecked()
    const warmupPath = testInfo.outputPath("provider-warmup-opt-in.png")
    await page.screenshot({ path: warmupPath, animations: "disabled" })
    await testInfo.attach("provider-warmup-opt-in", {
      path: warmupPath,
      contentType: "image/png",
    })
    await page.keyboard.press("Escape")
    await expect(openAIEditor).toHaveCount(0)
    await page.getByRole("button", { name: "OpenAI", exact: true }).click()
    await openAIEditor.getByText("Advanced settings", { exact: true }).click()
    await expect(
      openAIEditor.getByRole("checkbox", {
        name: "Prepare the next request while tools run",
      }),
    ).not.toBeChecked()
    await page.keyboard.press("Escape")
    await expect(openAIEditor).toHaveCount(0)
    await page
      .getByRole("button", { name: "Google Gemini", exact: true })
      .click()
    const geminiEditor = page.getByRole("dialog", {
      name: "Google Gemini",
      exact: true,
    })
    await geminiEditor.getByText("Advanced settings", { exact: true }).click()
    await expect(geminiEditor.getByLabel("API protocol")).toHaveText(
      "Gemini GenerateContent",
    )
    await expect(geminiEditor.getByLabel("API base URL")).toHaveValue(
      "https://generativelanguage.googleapis.com/v1beta",
    )
    await geminiEditor.getByLabel("API protocol").click()
    await page.keyboard.press("Escape")
    await expect(geminiEditor).toBeVisible()
    await expect(geminiEditor.getByLabel("API protocol")).toBeFocused()
    await geminiEditor.getByLabel("API protocol").click()
    await page
      .getByRole("option", { name: "OpenAI Chat Completions", exact: true })
      .click()
    await page.keyboard.press("Escape")
    await expect(geminiEditor).toHaveCount(0)
    await page
      .getByRole("button", { name: "Google Gemini", exact: true })
      .click()
    await geminiEditor.getByText("Advanced settings", { exact: true }).click()
    await expect(geminiEditor.getByLabel("API protocol")).toHaveText(
      "Gemini GenerateContent",
    )
    await page.keyboard.press("Escape")
    await expect(geminiEditor).toHaveCount(0)
    const search = page.getByRole("searchbox", { name: "Find a provider" })
    await search.fill("DeepSeek")
    await expect(search).toHaveValue("DeepSeek")
    await expect(
      page.getByRole("button", { name: "OpenAI", exact: true }),
    ).toHaveCount(0)
    await page.getByRole("button", { name: "DeepSeek", exact: true }).click()
    const editor = page.getByRole("dialog", { name: "DeepSeek", exact: true })
    await expect(
      editor.getByRole("textbox", { name: "API key", exact: true }),
    ).toBeFocused()
    await expect(
      editor.getByRole("textbox", { name: "API base URL", exact: true }),
    ).toBeHidden()
    const editorPath = testInfo.outputPath("provider-preset-editor.png")
    await page.screenshot({ path: editorPath, animations: "disabled" })
    await testInfo.attach("provider-preset-editor", {
      path: editorPath,
      contentType: "image/png",
    })
    await page.keyboard.press("Escape")
    await expect(editor).toHaveCount(0)
    await expect(search).toHaveValue("DeepSeek")
    await search.focus()
    await page.keyboard.press("Escape")
    await expect(search).toHaveValue("")
    await page.getByRole("button", { name: "Go back", exact: true }).click()
    await expect(
      page.getByRole("heading", { name: "Providers & accounts", exact: true }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Go forward", exact: true }).click()
    await page.getByRole("button", { name: /^Custom provider/ }).click()
    await page.getByText("Advanced settings", { exact: true }).click()
    await page
      .getByRole("textbox", { name: "Account name", exact: true })
      .fill("Smoke API")
    await page
      .getByRole("textbox", { name: "API key", exact: true })
      .fill("smoke-test-key")
    await page
      .getByRole("textbox", { name: "API base URL", exact: true })
      .fill(`http://127.0.0.1:${address.port}/v1`)
    await page
      .getByRole("button", { name: "Test connection", exact: true })
      .click()
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Connection test succeeded." }),
    ).toBeVisible()
    expect(requests).toHaveLength(1)
    await page.getByRole("button", { name: "Add account", exact: true }).click()
    await expect(page.getByRole("button", { name: /^Smoke API/ })).toBeVisible()
    await expect(
      page.getByRole("form", { name: "New provider", exact: true }),
    ).toHaveCount(0)
    await expect(page.getByRole("button", { name: /^Smoke API/ })).toBeEnabled()
    const enabled = page.getByRole("switch", { name: "Enable Smoke API" })
    await enabled.click()
    await expect(enabled).toHaveAttribute("aria-checked", "false")
    await page.getByRole("button", { name: "Undo", exact: true }).click()
    await expect(enabled).toHaveAttribute("aria-checked", "true")
    await page.getByRole("button", { name: /^Smoke API/ }).click()
    await expect(page.getByRole("tab")).toHaveCount(0)
    await expect(
      page.getByRole("switch", { name: "Enable smoke-model", exact: true }),
    ).toHaveAttribute("aria-checked", "true")
    await expect(
      page.getByRole("switch", { name: /image-generation|video-generation/ }),
    ).toHaveCount(0)
    await expect(
      page.getByText("Add an unlisted model", { exact: true }),
    ).toHaveCount(0)
    await page
      .getByRole("button", {
        name: "Edit settings for extra-coding",
        exact: true,
      })
      .click()
    const modelEditor = page.getByRole("textbox", {
      name: /Edit .*config\.toml/,
    })
    await modelEditor.press("ControlOrMeta+End")
    await modelEditor.press("Enter")
    await modelEditor.pressSequentially("contextWindowTokens = 64000")
    await expect(
      page.getByText("Applying changes…", { exact: true }),
    ).toHaveCount(0)
    // Reload and selector checks need durable settings, not transient save feedback.
    const waitForModelSettings = async (settings: ProviderModelSettings) => {
      const settingsClient = createAppRpcClient({
        apiBase: new URL(page.url()).origin,
      })
      try {
        const directory = await settingsClient.request("provider/list", {})
        const accountId = directory.accounts.find(
          (account) => account.displayName === "Smoke API",
        )?.name
        if (!accountId) throw new Error("Missing smoke account")
        await expect
          .poll(async () => {
            const catalog = await settingsClient.request(
              "provider/models/read",
              {
                provider: accountId,
              },
            )
            return catalog.settings
          })
          .toMatchObject(settings)
      } finally {
        settingsClient.close()
      }
    }
    await waitForModelSettings({
      "extra-coding": { contextWindowTokens: 64000 },
    })
    await expect(page.getByRole("alert")).toHaveCount(0)
    await page.getByRole("button", { name: "Go back", exact: true }).click()
    await expect(
      page.getByRole("complementary", { name: "Model configuration" }),
    ).toHaveCount(0)
    await page.getByRole("button", { name: "Go forward", exact: true }).click()
    await expect(modelEditor).toContainText("contextWindowTokens = 64000")
    await page.reload()
    // The graphical editor flow needs an active renderer after a full reload.
    // Electron may otherwise defer paints while its window is in the background.
    await page.bringToFront()
    await openProviderSettings(page)
    await page.getByRole("button", { name: /^Smoke API/ }).click()
    await page
      .getByRole("button", {
        name: "Edit settings for extra-coding",
        exact: true,
      })
      .click()
    await expect(modelEditor).toContainText("contextWindowTokens = 64000")
    await page
      .getByRole("button", { name: "Close model configuration" })
      .click()
    catalogModels = [
      ...catalogModels,
      { id: "future-coding", input_modalities: ["text"] },
    ]
    // The background discovery boundary publishes the new catalog; the user
    // never needs a refresh action to receive the provider-change notification.
    const catalogClient = createAppRpcClient({
      apiBase: new URL(page.url()).origin,
    })
    try {
      const directory = await catalogClient.request("provider/list", {})
      const accountId = directory.accounts.find(
        (account) => account.displayName === "Smoke API",
      )?.name
      if (!accountId) throw new Error("Missing smoke account")
      await catalogClient.request("provider/models/refresh", {
        provider: accountId,
      })
    } finally {
      catalogClient.close()
    }
    await expect(
      page.getByRole("switch", { name: "Enable future-coding", exact: true }),
    ).toHaveAttribute("aria-checked", "true")
    await page
      .getByRole("switch", { name: "Enable future-coding", exact: true })
      .click()
    await page
      .getByRole("switch", { name: "Enable extra-coding", exact: true })
      .click()
    await expect(
      page.getByText("Applying changes…", { exact: true }),
    ).toHaveCount(0)
    await waitForModelSettings({
      "extra-coding": { visible: false },
      "future-coding": { visible: false },
    })
    await expect(page.getByRole("alert")).toHaveCount(0)
    await page
      .getByRole("region", { name: "Account models", exact: true })
      .scrollIntoViewIfNeeded()
    const modelsScreenshot = testInfo.outputPath("provider-model-settings.png")
    await page.screenshot({ path: modelsScreenshot, animations: "disabled" })
    await testInfo.attach("provider-model-settings", {
      path: modelsScreenshot,
      contentType: "image/png",
    })
    await page
      .getByRole("button", { name: "Back to accounts", exact: true })
      .click()
    await expect(page.getByRole("button", { name: /^Smoke API/ })).toBeVisible()
    const screenshotPath = testInfo.outputPath("provider-connection.png")
    await page.screenshot({ path: screenshotPath })
    await testInfo.attach("provider-connection", {
      path: screenshotPath,
      contentType: "image/png",
    })

    await page.getByRole("button", { name: "Back to app", exact: true }).click()
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await expect(
      page.getByRole("button", { name: "New session project", exact: true }),
    ).toBeEnabled()
    await page
      .getByRole("button", { name: "Select model and effort", exact: true })
      .click()
    await expect(
      page.getByRole("button", { name: "future-coding", exact: true }),
    ).toHaveCount(0)
    await page.getByRole("button", { name: "smoke-model", exact: true }).click()
    await page
      .getByRole("textbox", { name: "Message the Mate", exact: true })
      .fill("Verify the configured provider turn.")
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page
        .getByRole("main")
        .getByText("Mock[1][2] provider reply", { exact: true }),
    ).toBeVisible()
    const checkToolImage = async () => {
      await expect(
        page.getByRole("button", { name: "Interrupt", exact: true }),
      ).toHaveCount(0)
      const response = page
        .getByRole("region", { name: "Response", exact: true })
        .filter({ hasText: "Mock[1][2] provider reply" })
      const activity = response.getByRole("button", { name: /^Worked for/ })
      await expect(activity).toHaveAttribute("aria-expanded", "false")
      const image = response
        .getByRole("region", { name: "Tool attachments" })
        .getByRole("img")
      await expect(image).toBeHidden()
      await activity.click()
      await expect(image).toBeVisible()
      await expect
        .poll(() =>
          image.evaluate((node) => (node as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0)
      await response
        .getByRole("button", { name: /^View image smoke\.png/ })
        .click()
      const parts = page.getByRole("region", {
        name: "Ordered tool result",
        exact: true,
      })
      await expect(
        parts.getByText("Read image: smoke.png", { exact: true }),
      ).toBeVisible()
      await expect(response.getByRole("img")).toHaveCount(1)
    }
    await checkToolImage()
    const sources = page.getByRole("region", { name: "Sources", exact: true })
    await expect(
      sources.getByRole("link", { name: "Provider source", exact: true }),
    ).toHaveAttribute("href", "https://example.org/source")
    await expect(
      sources.getByText("Unavailable source", { exact: true }),
    ).toBeVisible()
    await expect(
      sources.getByRole("link", { name: "Unavailable source", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "Interrupt", exact: true }),
    ).toHaveCount(0)
    await page.reload()
    await expect(
      page
        .getByRole("main")
        .getByText("Mock[1][2] provider reply", { exact: true }),
    ).toBeVisible()
    await expect(
      page
        .getByRole("region", { name: "Sources", exact: true })
        .getByRole("link", { name: "Provider source", exact: true }),
    ).toHaveAttribute("href", "https://example.org/source")
    await expect(
      page
        .getByRole("region", { name: "Sources", exact: true })
        .getByText("Unavailable source", { exact: true }),
    ).toBeVisible()
    await expect(
      page
        .getByRole("region", { name: "Sources", exact: true })
        .getByRole("link", { name: "Unavailable source", exact: true }),
    ).toHaveCount(0)
    await checkToolImage()
    const sourcesPath = testInfo.outputPath("citation-sources.png")
    await page.screenshot({ path: sourcesPath, animations: "disabled" })
    await testInfo.attach("citation-sources", {
      path: sourcesPath,
      contentType: "image/png",
    })
    await expect(
      page.getByRole("button", {
        name: "Select model and effort",
        exact: true,
      }),
    ).toContainText("smoke-model")

    const imageCaption = "Before attachment. Keep [Image 1]. After attachment."
    await runOrderedInputFlow(page, testInfo, imageCaption)
    const orderedRequest = JSON.parse(requests.at(-1)?.body ?? "{}") as {
      messages: { role: string; content: unknown }[]
    }
    expect(
      orderedRequest.messages
        .filter((message) => message.role === "user")
        .at(-1)?.content,
    ).toEqual([
      {
        type: "image_url",
        image_url: {
          url: expect.stringMatching(/^data:image\/png;base64,/),
          detail: "high",
        },
      },
      { type: "text", text: imageCaption },
    ])

    await runPdfInputFlow(page, testInfo, browserPdf)
    const pdfRequest = JSON.parse(requests.at(-1)?.body ?? "{}") as {
      messages: { role: string; content: unknown }[]
    }
    const pdfContent = pdfRequest.messages
      .filter((message) => message.role === "user")
      .at(-1)?.content
    // Unknown custom endpoints remain conservative: request projection expands
    // the PDF at its authored slot while durable history retains the original.
    expect(pdfContent).toEqual([
      { type: "text", text: expect.stringContaining("PDF ordered-smoke.pdf") },
      {
        type: "image_url",
        image_url: {
          url: expect.stringMatching(/^data:image\/jpeg;base64,/),
          detail: "high",
        },
      },
      { type: "text", text: "Before PDF. [Document 1]After PDF." },
    ])

    await runApprovalAndInterruption(page, testInfo)
    expect(approvedCommandResults).toBe(1)
    await expect.poll(() => interruptedStreamClosed).toBe(true)

    await openProviderSettings(page)
    await expect(page.getByRole("button", { name: /^Smoke API/ })).toBeVisible()
    await page.getByRole("button", { name: /^Smoke API/ }).click()
    const usage = page.getByRole("region", { name: "Provider usage" })
    await expect(
      usage.getByRole("cell").filter({ hasText: "Smoke API" }),
    ).toContainText("smoke-model")
    await expect(
      usage
        .getByRole("row")
        .filter({ hasText: "Smoke API" })
        .getByRole("cell", { name: "—", exact: true }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Back to accounts", exact: true })
      .click()
    await page.getByRole("button", { name: /^Smoke API/ }).click()
    await page
      .getByRole("button", { name: "Edit connection", exact: true })
      .click()
    await expect(
      page.getByRole("textbox", { name: "API key", exact: true }),
    ).toHaveValue("")
    await page
      .getByRole("textbox", { name: "Account name", exact: true })
      .fill("Smoke API updated")
    await expect(
      page.getByText("Applying changes…", { exact: true }),
    ).toHaveCount(0)
    await page.getByRole("button", { name: "Done", exact: true }).click()
    await expect(
      page.getByRole("form", { name: "Edit provider", exact: true }),
    ).toHaveCount(0)
    await page
      .getByRole("button", { name: "Edit connection", exact: true })
      .click()
    await expect(
      page.getByRole("textbox", { name: "API key", exact: true }),
    ).toHaveValue("")
    await page
      .getByRole("button", { name: "Test connection", exact: true })
      .click()
    await expect(
      page
        .getByRole("status")
        .filter({ hasText: "Connection test succeeded." }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Remove provider", exact: true })
      .click()
    await page.getByRole("button", { name: "Remove", exact: true }).click()
    await expect(page.getByRole("button", { name: /^Smoke API/ })).toHaveCount(
      0,
    )
    await expect(page.getByText("Add account", { exact: true })).toBeVisible()
    await page.getByRole("button", { name: "Back to app", exact: true }).click()
    await page.getByRole("button", { name: "New session", exact: true }).click()
    await expect(
      page.getByRole("button", { name: "New session project", exact: true }),
    ).toBeEnabled()
    await page
      .getByRole("button", { name: "Select model and effort", exact: true })
      .click()
    await expect(
      page.getByRole("button", { name: "smoke-model", exact: true }),
    ).toHaveCount(0)
    await expect(
      page.getByRole("button", { name: "scripted", exact: true }),
    ).toBeVisible()
    await page.keyboard.press("Escape")
    expect(requests.length).toBeGreaterThanOrEqual(3)
    for (const request of requests) {
      expect(request).toMatchObject({
        method: "POST",
        path: "/v1/chat/completions",
        authorization: "Bearer smoke-test-key",
      })
      expect(JSON.parse(request.body)).toMatchObject({
        model: "smoke-model",
        stream: true,
      })
    }
  } finally {
    endpoint.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      endpoint.close((error) => (error ? reject(error) : resolve())),
    )
  }
}

// Run unchanged against the built browser app and the packaged Electron app.
// Reload while approval and streaming are pending to exercise real socket replay.
async function runApprovalAndInterruption(
  page: Page,
  testInfo: TestInfo,
): Promise<void> {
  const composer = page.getByRole("textbox", {
    name: "Message the Mate",
    exact: true,
  })
  const interrupt = page.getByRole("button", { name: "Interrupt", exact: true })
  const permission = page.getByRole("group", {
    name: "Permission · Command execution: printf smoke-approved-command",
    exact: true,
  })
  await composer.fill("Verify approval and interrupted streaming.")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(permission).toBeVisible()
  await expect(interrupt).toBeVisible()
  await page.reload()
  await expect(permission).toBeVisible()
  await expect(
    permission.getByRole("button", { name: "Copy working directory" }),
  ).toBeVisible()
  await permission.getByRole("button", { name: "Allow", exact: true }).click()
  await expect(permission).toHaveCount(0)
  const streamed = page
    .getByRole("region", { name: "Current response", exact: true })
    .getByText("Streaming after approved command", { exact: true })
  await expect(streamed).toBeVisible()
  await expect(interrupt).toBeVisible()
  await page.reload()
  await expect(streamed).toBeVisible()
  await expect(interrupt).toBeVisible()
  await interrupt.click()
  await expect(interrupt).toHaveCount(0)
  await expect(permission).toHaveCount(0)
  await page.reload()
  await expect(
    page
      .getByRole("main")
      .getByRole("paragraph")
      .filter({ hasText: /^Verify approval and interrupted streaming\.$/ }),
  ).toBeVisible()
  await expect(interrupt).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toBeEnabled()
  await page.screenshot({ path: testInfo.outputPath("resume-ready.png") })
  await page.getByRole("button", { name: "Resume", exact: true }).click()
  await expect(
    page
      .getByRole("region", { name: "Response", exact: true })
      .getByText("Resumed provider reply", { exact: true }),
  ).toHaveCount(1)
  await expect(
    page.getByRole("button", { name: "Resume", exact: true }),
  ).toHaveCount(0)
  await expect(
    page
      .getByRole("main")
      .getByRole("paragraph")
      .filter({ hasText: /^Verify approval and interrupted streaming\.$/ }),
  ).toHaveCount(1)
  await page.screenshot({ path: testInfo.outputPath("resume-completed.png") })
  // An ordinary new input still starts another Turn after the continuation.
  await composer.fill("Verify a new turn after interruption.")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(
    page
      .getByRole("region", { name: "Response", exact: true })
      .getByText("New[1][2] turn provider reply", { exact: true }),
  ).toHaveCount(1)
  await expect(interrupt).toHaveCount(0)
}

async function openProviderSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page
    .getByRole("button", { name: "Providers & accounts", exact: true })
    .click()
  await expect(
    page.getByRole("button", { name: "Add account", exact: true }),
  ).toBeEnabled()
  if (
    await page
      .getByText("No accounts connected yet.", { exact: true })
      .isVisible()
  )
    await page.getByRole("button", { name: "Add account", exact: true }).click()
  await expect(
    page.getByRole("region", { name: "Provider settings", exact: true }),
  ).toBeVisible()
}

async function runOrderedInputFlow(
  page: Page,
  testInfo: TestInfo,
  imageCaption: string,
): Promise<void> {
  const toolImage = page
    .getByRole("region", { name: "Tool attachments", exact: true })
    .getByRole("img")
  const sourceUrl = await toolImage.getAttribute("src")
  if (sourceUrl === null) throw new Error("Smoke tool image URL is missing.")
  await page.evaluate(async (sourceUrl) => {
    const response = await fetch(sourceUrl)
    if (!response.ok) throw new Error("Smoke image could not be loaded.")
    const bytes = await response.arrayBuffer()
    const path = new URL(sourceUrl).pathname
    const match = /^\/rollouts\/([^/]+)\/assets\/(.+)$/.exec(path)
    if (!match?.[1] || !match[2])
      throw new Error("Smoke asset URL is not rollout-owned.")
    const rolloutId = decodeURIComponent(match[1])
    const assetPath = match[2].split("/").map(decodeURIComponent).join("/")
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: {
        importAttachmentFiles: async () => [
          {
            name: "ordered-smoke.png",
            mediaType: "image/png",
            detail: "high",
            sizeBytes: bytes.byteLength,
            file: {
              rolloutId,
              path: assetPath,
            },
          },
        ],
        discardDraftAttachments: async () => {},
      },
    })
  }, sourceUrl)
  try {
    const editor = page.getByRole("textbox", {
      name: "Message the Mate",
      exact: true,
    })
    await editor.fill(imageCaption)
    await editor.evaluate((node) => {
      const text = node.querySelector("p")?.firstChild
      if (text?.nodeType !== Node.TEXT_NODE)
        throw new Error("Smoke editor text is missing.")
      const selection = window.getSelection()
      const range = document.createRange()
      range.setStart(text, "Before attachment. ".length)
      range.collapse(true)
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
    })
    await editor.evaluate(async (node, sourceUrl) => {
      const response = await fetch(sourceUrl)
      const bytes = await response.arrayBuffer()
      const clipboardData = new DataTransfer()
      clipboardData.items.add(
        new File([bytes], "ordered-smoke.png", { type: "image/png" }),
      )
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        }),
      )
    }, sourceUrl)
    await expect(
      page.getByRole("button", {
        name: "Preview ordered-smoke.png",
        exact: true,
      }),
    ).toBeVisible()
    await expect(editor).toHaveText(imageCaption)
    await page.getByRole("button", { name: "Send", exact: true }).click()
    // Wide viewports also contain hidden navigation previews of each answer.
    // Count actual response regions, retaining the duplicate-reply check.
    const responses = page.getByRole("region", {
      name: "Response",
      exact: true,
    })
    await expect(responses).toHaveCount(2)
    await expect(
      responses.getByText("Mock[1][2] provider reply", { exact: true }),
    ).toHaveCount(2)
    await expect(
      page.getByRole("button", { name: "Interrupt", exact: true }),
    ).toHaveCount(0)
    const checkOrder = async () => {
      const before = page
        .getByRole("main")
        .locator(".message-bubble")
        .filter({ hasText: "Before attachment." })
      await expect(before).toBeVisible()
      const message = before.locator("..")
      expect(
        await message
          .locator(":scope > .message-bubble, :scope > .message-attachments")
          .evaluateAll((nodes) =>
            nodes.map((node) =>
              node.querySelector("img") ? "image" : node.textContent,
            ),
          ),
      ).toEqual(["image", imageCaption])
      const image = message.getByRole("img", {
        name: "ordered-smoke.png",
        exact: true,
      })
      await expect(image).toBeVisible()
      await expect
        .poll(() =>
          image.evaluate((node) => (node as HTMLImageElement).naturalWidth),
        )
        .toBeGreaterThan(0)
    }
    await checkOrder()
    await page.reload()
    await checkOrder()
    await page
      .getByRole("button", { name: "Preview ordered-smoke.png", exact: true })
      .click()
    const preview = page.getByRole("dialog", {
      name: "Preview ordered-smoke.png",
      exact: true,
    })
    const previewImage = preview.getByRole("img", { name: "ordered-smoke.png" })
    const size = () =>
      previewImage.evaluate((image) => {
        const { width, height } = image.getBoundingClientRect()
        return { width, height }
      })
    // This fixture is a real 16×16 PNG. Check browser layout, not only the
    // percentage label or a style computed with the same zoom formula.
    await expect.poll(size).toEqual({ width: 16, height: 16 })
    await preview.getByRole("button", { name: "Zoom in" }).click()
    await expect.poll(size).toEqual({ width: 20, height: 20 })
    await preview.getByRole("button", { name: "Reset zoom" }).click()
    await expect.poll(size).toEqual({ width: 16, height: 16 })
    await preview.getByRole("button", { name: "Zoom out" }).click()
    await expect.poll(size).toEqual({ width: 12, height: 12 })
    await preview.getByRole("button", { name: "Close preview" }).click()
    await expect(preview).toHaveCount(0)
    const selectedPart = page
      .getByRole("main")
      .locator('.message-bubble[data-context-kind="message"]')
      .filter({ hasText: "After attachment." })
    await selectedPart.evaluate((node) => {
      const range = document.createRange()
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      let text = walker.nextNode()
      while (text && !text.textContent?.includes("After attachment."))
        text = walker.nextNode()
      if (!text) throw new Error("Missing text after attachment")
      const start = (text.textContent ?? "").indexOf("After attachment.")
      range.setStart(text, start)
      range.setEnd(text, start + "After attachment.".length)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      node.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
    })
    await page.getByRole("button", { name: "Add to chat" }).click()
    const marker = page.getByRole("button", {
      name: "Open excerpt 1 in main conversation",
    })
    await expect(marker).toBeVisible()
    await expect
      .poll(() =>
        page.evaluate(() =>
          Array.from(CSS.highlights.get("yakitori-excerpts") ?? []).map(
            (range) => ({
              text: range.toString(),
            }),
          ),
        ),
      )
      .toEqual([{ text: "After attachment." }])
    await expect(
      page.getByRole("textbox", { name: "Excerpt comment (optional)" }),
    ).toBeFocused()
    await page.getByRole("button", { name: "Save comment" }).click()
    await marker.click()
    await page
      .getByRole("textbox", { name: "Excerpt comment (optional)" })
      .fill("Explain the text after the attachment.")
    const screenshot = testInfo.outputPath("ordered-user-input.png")
    await page.screenshot({ path: screenshot, animations: "disabled" })
    await testInfo.attach("ordered-user-input", {
      path: screenshot,
      contentType: "image/png",
    })
    await page.getByRole("button", { name: "Remove excerpt 1" }).click()
    await expect(marker).toHaveCount(0)
  } finally {
    await page.evaluate(() => {
      Reflect.deleteProperty(window, "yakitoriDesktop")
    })
  }
}

async function runPdfInputFlow(
  page: Page,
  testInfo: TestInfo,
  browserPdf: PdfAttachment,
): Promise<void> {
  await page.evaluate(
    (pdf) =>
      Object.defineProperty(window, "yakitoriDesktop", {
        configurable: true,
        value: {
          importAttachmentFiles: async () => [pdf],
          discardDraftAttachments: async () => {},
        },
      }),
    browserPdf,
  )
  try {
    const editor = page.getByRole("textbox", {
      name: "Message the Mate",
      exact: true,
    })
    await editor.fill("Before PDF. After PDF.")
    await editor.evaluate((node) => {
      const text = node.querySelector("p")?.firstChild
      if (text?.nodeType !== Node.TEXT_NODE)
        throw new Error("PDF smoke editor text missing")
      const range = document.createRange()
      range.setStart(text, "Before PDF. ".length)
      range.collapse(true)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.dispatchEvent(new Event("selectionchange"))
    })
    await editor.evaluate((node, base64) => {
      const bytes = Uint8Array.from(atob(base64), (character) =>
        character.charCodeAt(0),
      )
      const clipboardData = new DataTransfer()
      clipboardData.items.add(
        new File([bytes], "ordered-smoke.pdf", { type: "application/pdf" }),
      )
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        }),
      )
    }, smokePdfBytes.toString("base64"))
    await expect(
      editor.getByRole("button", {
        name: "Open attached PDF ordered-smoke.pdf",
      }),
    ).toBeVisible()
    await page
      .getByRole("button", { name: "Remove ordered-smoke.pdf", exact: true })
      .click()
    await editor.focus()
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+z" : "Control+z",
    )
    await expect(
      editor.getByRole("button", {
        name: "Open attached PDF ordered-smoke.pdf",
      }),
    ).toBeVisible()
    await page.getByRole("button", { name: "Send", exact: true }).click()
    await expect(
      page.getByRole("region", { name: "Response", exact: true }),
    ).toHaveCount(3)
    await expect(
      page.getByRole("button", { name: "Interrupt", exact: true }),
    ).toHaveCount(0)
    const checkOrder = async () => {
      const before = page
        .getByRole("main")
        .locator(".message-bubble")
        .filter({ hasText: "Before PDF." })
      await expect(before).toBeVisible()
      const message = before.locator("..")
      expect(
        await message
          .locator(
            ':scope > .message-bubble, :scope > section[aria-label="PDF attachment ordered-smoke.pdf"]',
          )
          .evaluateAll((nodes) =>
            nodes.map((node) =>
              node.tagName === "SECTION" ? "PDF" : node.textContent,
            ),
          ),
      ).toEqual(["PDF", "Before PDF. [Document 1]After PDF."])
      await expect(
        message.getByRole("link", { name: "Download PDF", exact: true }),
      ).toBeVisible()
    }
    await checkOrder()
    await page.reload()
    await checkOrder()
    const pending = page.waitForEvent("download")
    await page
      .getByRole("main")
      .getByRole("link", { name: "Download PDF", exact: true })
      .click()
    const download = await pending
    expect(download.suggestedFilename()).toBe("ordered-smoke.pdf")
    expect(await download.failure()).toBeNull()
    const stream = await download.createReadStream()
    if (stream === null) throw new Error("PDF download stream missing")
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    expect(Buffer.concat(chunks)).toEqual(smokePdfBytes)
    const screenshot = testInfo.outputPath("ordered-pdf-input.png")
    await page.screenshot({ path: screenshot, animations: "disabled" })
    await testInfo.attach("ordered-pdf-input", {
      path: screenshot,
      contentType: "image/png",
    })
  } finally {
    await page.evaluate(() => {
      Reflect.deleteProperty(window, "yakitoriDesktop")
    })
  }
}

// Configured executable -> production app RPC -> shared workspace, on both CI
// platforms. No provider credentials or model service are used by this child.
export async function runExternalEngineFlow(page: Page): Promise<void> {
  await page.getByRole("combobox", { name: "New session engine" }).click()
  await page.getByRole("option", { name: "Smoke ACP", exact: true }).click()
  const composer = page.getByRole("textbox", { name: "Message the Mate" })
  await composer.fill("permission")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  const permission = page.getByRole("group", {
    name: "Permission · Run fixture command",
    exact: true,
  })
  await expect(permission).toBeVisible()
  await expect(permission).toContainText("echo fixture")
  await page.reload()
  await expect(permission).toBeVisible()
  await permission
    .getByRole("button", { name: "Allow this", exact: true })
    .click()
  await expect(permission).toHaveCount(0)
  const responses = page.getByRole("region", { name: "Response", exact: true })
  await expect(responses).toContainText("opaque:allow/once")
  await expect(
    page.getByRole("button", { name: "Interrupt", exact: true }),
  ).toHaveCount(0)
  await composer.fill("cancel")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  const current = page.getByRole("region", {
    name: "Current response",
    exact: true,
  })
  await expect(current.getByText("first", { exact: true })).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Interrupt", exact: true }),
  ).toBeVisible()
  await page.reload()
  await expect(current.getByText("first", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Interrupt", exact: true }).click()
  await expect(responses).toHaveCount(2)
  await responses
    .last()
    .getByRole("button", { name: /^Worked for/ })
    .click()
  await expect(responses.last()).toContainText("cancellation tail")
  await expect(
    page.getByRole("button", { name: /^(Interrupt|Stopping)$/ }),
  ).toHaveCount(0)
  await page.reload()
  await responses
    .last()
    .getByRole("button", { name: /^Worked for/ })
    .click()
  await expect(responses.last()).toContainText("cancellation tail")
  await expect(
    page.getByRole("button", { name: /^(Interrupt|Stopping)$/ }),
  ).toHaveCount(0)
  await expect(
    page.getByRole("button", { name: "Select model and effort", exact: true }),
  ).toHaveCount(0)
  await composer.fill("structured")
  await page.getByRole("button", { name: "Send", exact: true }).click()
  await expect(
    responses.last().getByText("The ACP fixture is ready.", { exact: true }),
  ).toBeVisible()
  await responses
    .last()
    .getByRole("button", { name: /^Worked for/ })
    .click()
  await expect(
    responses.last().getByRole("button", { name: /Edit.*fixture.txt/ }),
  ).toBeVisible()
  await responses
    .last()
    .getByRole("button", { name: /Edit.*fixture.txt/ })
    .click()
  const locations = responses
    .last()
    .getByRole("region", { name: "Tool file locations" })
  await expect(locations.getByRole("button")).toHaveText([
    "/fixture/fixture.txt:2",
    "/fixture/related.txt:7",
  ])
  await responses
    .last()
    .getByRole("button", { name: "Updated plan · 1/1 completed" })
    .click()
  await expect(
    responses.last().getByText("Check the fixture", { exact: true }),
  ).toBeVisible()
}
