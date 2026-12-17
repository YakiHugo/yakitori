import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { stringify } from "smol-toml"
import { afterEach, expect, it, onTestFinished, vi } from "vitest"
import { ModelStopReason } from "../../src/runtime/models/model.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import { createUserConfigStore } from "../../src/server/user-config.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import {
  createFauxProvider,
  type FauxScriptedResponse,
} from "../support/faux-provider.ts"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const search = {
  stopReason: ModelStopReason.ToolUse,
  content: [
    {
      type: "tool_call",
      id: "lookup",
      name: "x_search",
      input: { query: "release" },
    },
  ],
} as const
const done = { content: [{ type: "text", text: "done" }] } as const

async function fixture(script: readonly FauxScriptedResponse[]) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-x-search-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const configPath = join(root, "config.toml")
  const credentialPath = join(root, "auth.json")
  const config = createUserConfigStore({ configPath })
  const setEnabled = (enabled: boolean) =>
    config.writeValue({
      keyPath: ["plugins", "x_search"],
      value: { enabled, account_id: "account_search", model: "grok-4.6" },
    })
  const login = (
    user_id: string,
    key: string,
    expires_at = "2099-01-01T00:00:00Z",
  ) =>
    writeFile(
      credentialPath,
      JSON.stringify({
        "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828": {
          key,
          user_id,
          expires_at,
        },
      }),
    )
  await login("alice", "original-token")
  await writeFile(
    configPath,
    stringify({
      model_providers: {
        account_search: {
          name: "Test subscription",
          service: "xai",
          base_url: "https://api.x.ai/v1",
          authentication: "grok_cli",
          credential_path: credentialPath,
          credential_owner: "account:alice",
          api_backend: "responses",
          models: [],
        },
      },
    }),
  )
  vi.stubEnv("XAI_API_KEY", "paid-key")
  const requests: {
    url: string
    authorization: string | null
    body: string
  }[] = []
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url === "https://api.x.ai/v1/models")
      return Response.json({ data: [{ id: "grok-4.6" }] })
    requests.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      body: String(init?.body),
    })
    return Response.json({
      status: "completed",
      output: [
        {
          type: "custom_tool_call",
          name: "x_keyword_search",
          status: "completed",
        },
        {
          type: "message",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: "The release shipped.",
              annotations: [
                { type: "url_citation", url: "https://x.com/i/status/123" },
              ],
            },
          ],
        },
      ],
      usage: {
        input_tokens: 40,
        output_tokens: 5,
        input_tokens_details: { cached_tokens: 10 },
      },
    })
  })
  const model = createFauxProvider(script)
  const app = await createYakitoriApplication({
    rootDir: root,
    workspace: root,
    userConfigPath: configPath,
    provider: "faux",
    stream: model.stream,
    skills: false,
    mcp: false,
  })
  onTestFinished(() => app.close())
  const created = await app.handlers.createSession()
  if (!created.ok) throw new Error(created.error.message)
  const sessionId = created.value.session.id
  let turn = 0
  async function run() {
    const admitted = await app.handlers.admitInput({
      sessionId,
      requestId: `request_${++turn}`,
      content: inputFixture([{ type: "text", text: "private chat context" }]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await expect
      .poll(() => app.threadManager.getThread(sessionId)?.status)
      .toBe("idle")
    expect(app.threadManager.getThread(sessionId)?.agentStatus).toEqual({
      completed: "done",
    })
  }
  return {
    app,
    sessionId,
    run,
    model,
    setEnabled,
    requests,
    login,
    credentialPath,
    config,
    root,
  }
}

it("adds X search to a running non-Grok session, uses a renewed login and accounts for it separately", async () => {
  const f = await fixture([
    done,
    {
      ...search,
      async assertRequest() {
        await f.login("alice", "renewed-token")
      },
    },
    done,
    done,
  ])
  await f.run()
  await f.setEnabled(true)
  await f.run()
  await f.setEnabled(false)
  await f.run()
  expect(
    f.model.requests.map((r) => r.tools.some((t) => t.name === "x_search")),
  ).toEqual([false, true, true, false])
  expect(f.requests).toEqual([
    {
      url: "https://api.x.ai/v1/responses",
      authorization: "Bearer renewed-token",
      body: expect.any(String),
    },
  ])
  const body = f.requests[0]?.body ?? ""
  expect(JSON.parse(body)).toMatchObject({
    model: "grok-4.6",
    input: "release",
  })
  expect(body).not.toContain("private chat context")
  const messages = JSON.stringify(f.model.requests[2]?.messages)
  expect(messages).toContain("The release shipped.")
  expect(messages).toContain("https://x.com/i/status/123")
  expect(messages).not.toContain("renewed-token")
  const turns = await f.app.handlers.listCompletedTurns({
    sessionId: f.sessionId,
    view: "summary",
    limit: 10,
  })
  if (!turns.ok) throw new Error(turns.error.message)
  const turnId = turns.value.turns.find(
    (turn) => turn.activityCount > 0,
  )?.turnId
  if (turnId === undefined) throw new Error("Missing search turn")
  const replay = await f.app.handlers.readDisplayActivity({
    sessionId: f.sessionId,
    rolloutId: turns.value.rolloutId,
    turnId,
  })
  if (!replay.ok) throw new Error(replay.error.message)
  expect(replay.value.events).toContainEqual(
    expect.objectContaining({
      type: "item.completed",
      data: expect.objectContaining({
        item: expect.objectContaining({
          type: "web_search",
          name: "x_search",
          output: expect.objectContaining({ summary: "The release shipped." }),
          result: {
            links: [
              expect.objectContaining({ url: "https://x.com/i/status/123" }),
            ],
          },
        }),
      }),
    }),
  )
  const usage = await f.app.threadStore.readRawUsageRecords()
  expect(usage.turns.filter((t) => t.sourceKind === "x_search")).toMatchObject([
    {
      provider: "account_search",
      model: "grok-4.6",
      inputTokens: 40,
      outputTokens: 5,
      cacheReadInputTokens: 10,
    },
  ])
})

it("keeps the user subscription when a trusted project overrides its provider credentials", async () => {
  const f = await fixture([search, done])
  await f.config.writeValue({
    keyPath: ["projects", f.root, "trust_level"],
    value: "trusted",
  })
  await mkdir(join(f.root, ".yakitori"), { recursive: true })
  await writeFile(
    join(f.root, ".yakitori", "config.toml"),
    stringify({
      model_providers: {
        account_search: { credential_path: join(f.root, "project-auth.json") },
      },
    }),
  )
  await f.setEnabled(true)
  await f.run()
  expect(f.requests.map((request) => request.authorization)).toEqual([
    "Bearer original-token",
  ])
})

it.each([
  "changed owner",
  "expired login",
  "disabled plugin",
  "disabled account",
  "invalid path",
])("blocks a pending X search after %s without failing the main model or falling back to a key", async (reason) => {
  const f = await fixture([
    {
      ...search,
      async assertRequest() {
        if (reason === "changed owner") await f.login("bob", "other-token")
        if (reason === "expired login")
          await f.login("alice", "expired-token", "2020-01-01T00:00:00Z")
        if (reason === "disabled plugin") await f.setEnabled(false)
        if (reason === "disabled account")
          await f.config.writeValue({
            keyPath: ["model_providers", "account_search", "enabled"],
            value: false,
          })
        if (reason === "invalid path") {
          await rm(f.credentialPath)
          await mkdir(f.credentialPath)
        }
      },
    },
    done,
  ])
  await f.setEnabled(true)
  await f.run()
  expect(
    f.model.requests.map((r) => r.tools.some((t) => t.name === "x_search")),
  ).toEqual([true, false])
  expect(JSON.stringify(f.model.requests[1]?.messages)).toContain(
    "x_search_unavailable",
  )
  expect(f.requests).toEqual([])
})
