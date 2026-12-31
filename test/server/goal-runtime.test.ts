import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ThreadGoal } from "../../src/core/goal.ts"
import { SqliteGoalStore } from "../../src/core/sqlite-goal-store.ts"
import { createConfiguredModelsManager } from "../../src/runtime/models/configured-models-manager.ts"
import type {
  ModelRequest,
  ModelResponse,
  StreamFn,
} from "../../src/runtime/models/model.ts"
import { createModelProvider } from "../../src/runtime/models/model-provider.ts"
import type { UserShellEnv } from "../../src/runtime/user-shell-env.ts"
import {
  createYakitoriApplication,
  type YakitoriApplication,
} from "../../src/server/application.ts"
import type { ApplicationResult } from "../../src/server/application-result.ts"
import { InputQueue } from "../../src/server/input-queue.ts"

import { inputFixture } from "../fixtures/user-input.ts"
import { deferred } from "./rpc/testkit.ts"

const roots: string[] = []
const applications = new Set<YakitoriApplication>()

beforeEach(() => {
  for (const name of [
    "YAKITORI_PROVIDER",
    "YAKITORI_MODEL",
    "YAKITORI_FAUX_SCENARIO",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "XAI_API_KEY",
    "KIMI_API_KEY",
  ]) {
    vi.stubEnv(name, undefined)
  }
  vi.stubEnv("CODEX_HOME", join(tmpdir(), "yakitori-goal-missing-codex"))
  vi.stubEnv(
    "GROK_CREDENTIALS",
    join(tmpdir(), "yakitori-goal-missing-auth.json"),
  )
})

afterEach(async () => {
  for (const application of applications) await application.close()
  applications.clear()
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function app(
  stream: StreamFn,
  existingRoot?: string,
  userShellEnv?: UserShellEnv,
  reviewProvider?: StreamFn | "acp",
) {
  const rootDir =
    existingRoot ?? (await mkdtemp(join(tmpdir(), "yakitori-goal-runtime-")))
  if (existingRoot === undefined) roots.push(rootDir)
  const workspace = join(rootDir, "workspace")
  await mkdir(workspace, { recursive: true })
  const application = await createYakitoriApplication({
    rootDir,
    workspace,
    userConfigPath: join(rootDir, "config.toml"),
    provider: "faux",
    model: "scripted",
    ...(reviewProvider === "acp"
      ? {
          acpEngines: [
            {
              id: "fixture",
              label: "Independent review",
              command: process.execPath,
              args: [
                fileURLToPath(
                  new URL("../fixtures/acp/goal-review.mjs", import.meta.url),
                ),
                "verdict",
              ],
              env: { REVIEW_TRACE: join(rootDir, "trace") },
            },
          ],
        }
      : {}),
    ...(typeof reviewProvider === "function"
      ? {
          providerPlugins: [
            {
              id: "review",
              createProviders: () => ({
                independent: createModelProvider({
                  info: {
                    id: "independent",
                    wireApi: "openai_chat_completions",
                    capabilities: {},
                    retry: { maxAttempts: 2 },
                  },
                  models: createConfiguredModelsManager({
                    provider: "independent",
                    serviceId: "tencent",
                    models: [
                      { id: "hy-vision-2.0-instruct" },
                      {
                        id: "review-model",
                        efforts: ["high", "medium"],
                        speeds: ["standard", "fast"],
                        contextWindowTokens: 128_000,
                      },
                    ],
                  }),
                  stream: reviewProvider,
                }),
              }),
            },
          ],
        }
      : { modelDirectory: { listModels: async () => [] } }),
    stream,
    ...(userShellEnv === undefined ? {} : { userShellEnv }),
  })
  applications.add(application)
  return { application, rootDir }
}

async function close(application: YakitoriApplication): Promise<void> {
  applications.delete(application)
  await application.close()
}

function body<T>(result: ApplicationResult<T>): T {
  if (!result.ok)
    throw new Error(`${result.error.code}: ${result.error.message}`)
  return result.value
}

const final = (
  text: string,
  usage?: ModelResponse["usage"],
): ModelResponse => ({
  stopReason: "end_turn",
  content: [{ type: "text", text }],
  ...(usage === undefined ? {} : { usage }),
})
const complete = final("Implemented and verified.")
const accepted = final(
  JSON.stringify({ verdict: "complete", reason: "All checks passed." }),
)
const more = final(
  JSON.stringify({
    verdict: "continue",
    reason: "Run the missing regression test.",
  }),
)
function step(
  response: ModelResponse,
  gate?: ReturnType<typeof deferred<void>>,
) {
  return { response, gate, entered: deferred<ModelRequest>() }
}

function script(...steps: ReturnType<typeof step>[]) {
  const requests: ModelRequest[] = []
  const stream: StreamFn = async function* (request) {
    const next = steps[requests.length]
    requests.push(request)
    if (next === undefined)
      throw new Error(`Unexpected model request ${requests.length}.`)
    next.entered.resolve(request)
    if (next.gate !== undefined && !request.signal?.aborted) {
      const aborted = deferred<void>()
      const onAbort = () => aborted.resolve()
      request.signal?.addEventListener("abort", onAbort, { once: true })
      try {
        await Promise.race([next.gate.promise, aborted.promise])
      } finally {
        request.signal?.removeEventListener("abort", onAbort)
      }
    }
    if (request.signal?.aborted) yield { type: "cancelled" }
    else yield { type: "response", response: next.response }
  }
  return { stream, requests }
}

async function idle(
  application: YakitoriApplication,
  sessionId: string,
): Promise<void> {
  const thread = application.threadManager.getThread(sessionId)
  if (thread === undefined || thread.status === "idle") return
  await new Promise<void>((resolve) => {
    const unsubscribe = thread.subscribeStatus((status) => {
      if (status !== "idle") return
      unsubscribe()
      resolve()
    })
  })
  await application.threadStore.flushThread(sessionId)
}

async function readGoal(
  application: YakitoriApplication,
  sessionId: string,
): Promise<ThreadGoal | null> {
  return body(await application.goals.read({ sessionId })).goal
}

async function createSession(
  application: YakitoriApplication,
): Promise<string> {
  return body(await application.handlers.createSession({ title: "Goal test" }))
    .session.id
}

describe("goal runtime", () => {
  it("allows one worker turn to finish after a separately selected review and records physical attempts", async () => {
    const response = step(final("Ready", { inputTokens: 7, outputTokens: 3 }))
    const verdict = step({
      ...accepted,
      usage: { inputTokens: 20, cacheReadInputTokens: 15, outputTokens: 4 },
    })
    const provider = script(response, verdict)
    let attempts = 0
    const stream: StreamFn = async function* (request) {
      if (request.system[0]?.id === "goal-review" && ++attempts === 1) {
        yield {
          type: "failure",
          failure: {
            kind: "rate_limited",
            stage: "model_event",
            provider: "independent",
            wireApi: "openai_chat_completions",
            message: "retry",
            retryAfterMs: 0,
          },
          usage: { inputTokens: 8, cacheReadInputTokens: 6, outputTokens: 1 },
        }
        return
      }
      yield* provider.stream(request)
    }
    const { application, rootDir } = await app(
      provider.stream,
      undefined,
      undefined,
      stream,
    )
    const sessionId = await createSession(application)
    const reviewer = {
      kind: "native",
      selection: {
        provider: "independent",
        model: "review-model",
        effort: "high",
        speed: "fast",
      },
    } as const
    body(
      await application.goals.set({
        sessionId,
        objective: "Verify the work",
        reviewer,
      }),
    )
    await response.entered.promise
    await idle(application, sessionId)
    const goal = await readGoal(application, sessionId)
    expect(goal, goal?.reviews?.[0]?.reason).toMatchObject({
      status: "complete",
      tokensUsed: 22,
      reviewer,
      reviews: [{ verdict: "complete", model: "review-model", tokensUsed: 12 }],
    })
    expect(provider.requests.map((r) => r.target)).toMatchObject([
      { provider: "faux", model: "scripted" },
      {
        provider: "independent",
        model: "review-model",
        effort: "high",
        speed: "fast",
      },
    ])
    expect(
      (await application.threadStore.readRawUsageRecords()).turns
        .filter((t) => t.sourceKind === "goal_review")
        .sort((a, b) => a.inputTokens - b.inputTokens),
    ).toMatchObject([
      {
        model: "review-model",
        inputTokens: 8,
        cacheReadInputTokens: 6,
        outputTokens: 1,
      },
      {
        model: "review-model",
        inputTokens: 20,
        cacheReadInputTokens: 15,
        outputTokens: 4,
      },
    ])
    await close(application)
    const { application: reopened } = await app(script().stream, rootDir)
    expect(await readGoal(reopened, sessionId)).toEqual(goal)
    expect(
      (await reopened.threadStore.readRawUsageRecords()).turns.filter(
        (t) => t.sourceKind === "goal_review",
      ),
    ).toHaveLength(2)
  })

  it("routes review to the requested external model while keeping execution native", async () => {
    const response = step(
      final("All tasks done", { inputTokens: 1, outputTokens: 5 }),
    )
    const provider = script(response)
    const { application } = await app(
      provider.stream,
      undefined,
      undefined,
      "acp",
    )
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Confirm the results",
        reviewer: {
          kind: "acp",
          engineId: "fixture",
          model: { configId: "brain", value: "flagship" },
          effort: { configId: "depth", value: "high" },
        },
      }),
    )
    await response.entered.promise
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "complete",
      tokensUsed: 20,
      reviews: [{ reason: "Checked with flagship high", tokensUsed: 14 }],
    })
    expect(provider.requests).toHaveLength(1)
    expect(
      (await application.threadStore.readRawUsageRecords()).turns,
    ).toContainEqual(
      expect.objectContaining({
        sourceKind: "goal_review",
        provider: "fixture",
        model: "flagship",
        inputTokens: 12,
        outputTokens: 5,
      }),
    )
    const next = body(
      await application.goals.set({
        sessionId,
        objective: "Review again later",
        status: "paused",
      }),
    ).goal
    expect(next.reviews).toBeUndefined()
    expect(next.tokensUsed).toBe(0)
  })

  it("never offers or runs workspace inspections for a chat-only reviewer", async () => {
    const review = step(
      final(JSON.stringify({ inspect: { kind: "read", path: "result.txt" } })),
    )
    const reviewer = script(review, step(accepted))
    const { application, rootDir } = await app(
      script(step(complete)).stream,
      undefined,
      undefined,
      reviewer.stream,
    )
    await writeFile(join(rootDir, "workspace", "result.txt"), "private result")
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Verify result.txt",
        reviewer: {
          kind: "native",
          selection: { provider: "independent", model: "hy-vision-2.0-instruct" },
        },
      }),
    )
    const request = await review.entered.promise
    await idle(application, sessionId)
    expect(request.system[0]?.text).not.toContain('"inspect"')
    expect(reviewer.requests).toHaveLength(1)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "blocked",
      reviews: [{ verdict: "error" }],
    })
  })

  it("checks the real workspace through read-only evidence requests without changing executor history", async () => {
    const review = step(
      final(JSON.stringify({ inspect: { kind: "read", path: "result.txt" } })),
    )
    const last = step(accepted)
    const provider = script(step(complete), review, last)
    const { application, rootDir } = await app(provider.stream)
    await writeFile(
      join(rootDir, "workspace", "result.txt"),
      "artifact verified 4873",
    )
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Verify result.txt",
      }),
    )
    await review.entered.promise
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "complete",
      reviews: [{ inspections: ["read result.txt"] }],
    })
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain(
      "artifact verified 4873",
    )
    expect(provider.requests[2]?.tools).toEqual([])
    const stored = await application.threadStore.readThread(sessionId)
    expect(JSON.stringify(stored?.rollout)).not.toContain(
      "artifact verified 4873",
    )
  })

  it.each([
    ["an invalid response", final("approved"), "blocked", "error"],
    [
      "waiting for user access",
      final(
        JSON.stringify({ verdict: "blocked", reason: "Needs user access." }),
      ),
      "blocked",
      "blocked",
    ],
    [
      "a review that spends the budget",
      { ...more, usage: { inputTokens: 6, outputTokens: 4 } },
      "budget_limited",
      "continue",
    ],
    [
      "an unauthorized write",
      final(
        JSON.stringify({
          inspect: { kind: "write", path: "output", text: "bad" },
        }),
      ),
      "blocked",
      "error",
    ],
  ] as const)("stops instead of looping on %s", async (_case, review, status, verdict) => {
    const response = step(complete)
    const provider = script(response, step(review))
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Check status",
        tokenBudget: 10,
      }),
    )
    await response.entered.promise
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status,
      reviews: [{ verdict, reason: expect.any(String) }],
    })
    expect(provider.requests).toHaveLength(2)
  })

  it("pauses a repeated dispute and never treats it as a completion", async () => {
    const last = step(more)
    const provider = script(
      step(complete),
      step(more),
      step(complete),
      step(more),
      step(complete),
      last,
    )
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({ sessionId, objective: "Run regressions" }),
    )
    await last.entered.promise
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "blocked",
    })
    expect(provider.requests).toHaveLength(6)
  })

  it("does not silently fall back from an unavailable reviewer", async () => {
    const response = step(complete)
    const provider = script(response)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Review tests",
        reviewer: {
          kind: "native",
          selection: { provider: "missing-review", model: "requested" },
        },
      }),
    )
    await response.entered.promise
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "blocked",
      reviews: [{ model: "requested", verdict: "error" }],
    })
    expect(provider.requests).toHaveLength(1)
  })

  it("sends evidence for independent review and delivers feedback as developer context", async () => {
    const first = step(final("Made progress"))
    const finish = step(complete)
    const wrap = step(accepted)
    const provider = script(first, step(more), finish, wrap)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Implement the complete feature",
      }),
    )
    const request = await first.entered.promise
    await wrap.entered.promise
    await idle(application, sessionId)

    expect(
      request.messages.some(
        (message) =>
          message.role === "developer" &&
          JSON.stringify(message).includes("Implement the complete feature"),
      ),
    ).toBe(true)
    expect(
      request.messages.some(
        (message) => message.role === "user" && message.context === undefined,
      ),
    ).toBe(false)
    expect((await readGoal(application, sessionId))?.status).toBe("complete")
    const stored = await application.threadStore.readThread(sessionId)
    expect(
      stored?.rollout.filter(({ item }) => item.type === "turn_started"),
    ).toHaveLength(2)
    expect(
      stored?.rollout.some(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.item.role === "user" &&
          item.item.item.context === undefined,
      ),
    ).toBe(false)
    expect(
      body(await application.handlers.readSession({ sessionId })).session.counts
        .inputs,
    ).toBe(0)
    expect(provider.requests).toHaveLength(4)
    expect(provider.requests[1]?.tools).toEqual([])
    expect(provider.requests[1]?.system[0]?.id).toBe("goal-review")
    expect(JSON.stringify(provider.requests[2]?.messages)).toContain(
      "Run the missing regression test.",
    )
    expect(JSON.stringify(provider.requests[3]?.messages)).toContain(
      "Made progress",
    )
    expect(
      (await readGoal(application, sessionId))?.reviews?.map((r) => r.verdict),
    ).toEqual(["continue", "complete"])
  })

  it("pauses continuation without aborting the running request and resumes from idle", async () => {
    const release = deferred<void>()
    const first = step(final("Current work finished"), release)
    const finish = step(complete)
    const wrap = step(accepted)
    const provider = script(first, finish, wrap)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Keep working",
      }),
    )
    const running = await first.entered.promise
    body(await application.goals.set({ sessionId, status: "paused" }))
    expect(running.signal?.aborted).toBe(false)
    release.resolve()
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.status).toBe("paused")
    expect(provider.requests).toHaveLength(1)

    body(await application.goals.set({ sessionId, status: "active" }))
    await wrap.entered.promise
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.status).toBe("complete")
    expect(provider.requests).toHaveLength(3)
  })

  it("keeps a chat started during a pause out of review when the goal resumes mid-reply", async () => {
    const release = deferred<void>()
    const chat = step(final("Private chat reply"), release)
    const review = step(accepted)
    const provider = script(chat, step(complete))
    const reviewer = script(review)
    const { application } = await app(provider.stream, undefined, undefined, reviewer.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Verify the implementation",
        status: "paused",
        reviewer: {
          kind: "native",
          selection: { provider: "independent", model: "review-model" },
        },
      }),
    )
    body(
      await application.handlers.admitInput({
        sessionId,
        requestId: "request_paused_chat",
        content: inputFixture([{ type: "text", text: "Private chat question" }]),
      }),
    )
    await chat.entered.promise
    body(await application.goals.set({ sessionId, status: "active" }))
    release.resolve()
    const request = await review.entered.promise
    await idle(application, sessionId)
    const evidence = JSON.stringify(request.messages)
    expect(evidence).not.toContain("Private chat")
    expect(evidence).toContain("Implemented and verified.")
    expect((await readGoal(application, sessionId))?.status).toBe("complete")
  })

  it("continues an active goal when an idle loaded conversation is restored from the archive", async () => {
    const releaseWork = deferred<void>()
    const first = step(final("Progress before archiving"), releaseWork)
    const provider = script(first, step(more), step(complete), step(accepted))
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Keep working after this conversation is restored",
      }),
    )
    await first.entered.promise
    const thread = application.threadManager.getThread(sessionId)
    const eligibilityEntered = deferred<void>()
    const releaseEligibility = deferred<void>()
    const archivedEligibilityRead = deferred<void>()
    const readPresentation = application.sidebar.presentation.bind(
      application.sidebar,
    )
    let delayIdleRead = true
    vi.spyOn(application.sidebar, "presentation").mockImplementation(
      async (id) => {
        if (id === sessionId && delayIdleRead && thread?.status === "idle") {
          delayIdleRead = false
          eligibilityEntered.resolve()
          await releaseEligibility.promise
          const presentation = await readPresentation(id)
          archivedEligibilityRead.resolve()
          return presentation
        }
        return readPresentation(id)
      },
    )
    try {
      // Archive in the real idle window before the next automatic admission
      // has finished reading eligibility from storage.
      releaseWork.resolve()
      await eligibilityEntered.promise
      body(
        await application.handlers.updateSidebar({
          type: "session",
          sessionId,
          archived: true,
        }),
      )
      releaseEligibility.resolve()
      await archivedEligibilityRead.promise
      expect((await readGoal(application, sessionId))?.status).toBe("active")
      expect(thread?.status).toBe("idle")
      expect(provider.requests).toHaveLength(2)
      expect(application.threadManager.getThread(sessionId)).toBe(thread)

      body(
        await application.handlers.updateSidebar({
          type: "session",
          sessionId,
          archived: false,
        }),
      )
      await vi.waitFor(() => {
        expect(provider.requests).toHaveLength(4)
      })
      await idle(application, sessionId)
      expect((await readGoal(application, sessionId))?.status).toBe("complete")
      expect(application.threadManager.getThread(sessionId)).toBe(thread)
    } finally {
      releaseEligibility.resolve()
    }
  })

  it("explicit cancellation pauses the goal and interrupts the current turn", async () => {
    const first = step(final("Unreachable result"), deferred<void>())
    const provider = script(first)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Keep working",
      }),
    )
    const request = await first.entered.promise
    const active = body(await application.handlers.readSession({ sessionId }))
      .session.activeTurnId
    expect(active).toBeDefined()
    body(await application.handlers.cancelTurn({ sessionId, turnId: active }))
    await idle(application, sessionId)
    expect(request.signal?.aborted).toBe(true)
    expect((await readGoal(application, sessionId))?.status).toBe("paused")
    const stored = await application.threadStore.readThread(sessionId)
    expect(
      stored?.rollout
        .filter(({ item }) => item.type === "turn_completed")
        .map(({ item }) =>
          item.type === "turn_completed" ? item.outcome : undefined,
        ),
    ).toEqual(["interrupted"])
    expect(provider.requests).toHaveLength(1)
  })

  it("excludes cached input tokens and accounts the finishing turn when a reduced budget is spent", async () => {
    const first = step(
      final("First progress", {
        inputTokens: 100,
        cacheReadInputTokens: 80,
        outputTokens: 5,
      }),
    )
    const release = deferred<void>()
    const second = step(
      {
        stopReason: "tool_use",
        content: [
          {
            type: "tool_call",
            id: "inspect_files",
            name: "list_dir",
            input: { dir_path: "." },
          },
        ],
        usage: { inputTokens: 90, cacheReadInputTokens: 70, outputTokens: 5 },
      },
      release,
    )
    const wrap = step(
      final("Budget spent; here is the remaining work", {
        inputTokens: 10,
        cacheReadInputTokens: 8,
        outputTokens: 3,
      }),
    )
    const provider = script(first, step(more), second, wrap)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Work within the requested budget",
        tokenBudget: 50,
      }),
    )
    await second.entered.promise
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "active",
      tokensUsed: 25,
      tokenBudget: 50,
    })
    expect(
      body(await application.goals.set({ sessionId, tokenBudget: 25 })).goal
        .status,
    ).toBe("budget_limited")
    release.resolve()
    const wrapRequest = await wrap.entered.promise
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "budget_limited",
      tokensUsed: 55,
      tokenBudget: 25,
    })
    expect(JSON.stringify(wrapRequest.messages)).toContain("budget")
    expect(provider.requests).toHaveLength(4)
    const stored = await application.threadStore.readThread(sessionId)
    expect(
      stored?.rollout.filter(({ item }) => item.type === "turn_started"),
    ).toHaveLength(2)
  })

  it("preserves completed goals across restart and resumes active goals only after their thread loads", async () => {
    const completedWrap = step(accepted)
    const activeWork = step(final("Still pursuing the goal"), deferred<void>())
    const provider = script(step(complete), completedWrap, activeWork)
    const { application, rootDir } = await app(provider.stream)
    const completedId = await createSession(application)
    body(
      await application.goals.set({
        sessionId: completedId,
        objective: "Finish and persist",
      }),
    )
    await completedWrap.entered.promise
    await idle(application, completedId)
    const completed = await readGoal(application, completedId)
    const activeId = await createSession(application)
    body(
      await application.goals.set({
        sessionId: activeId,
        objective: "Continue after loading",
      }),
    )
    await activeWork.entered.promise
    await close(application)

    const resumedFinish = step(complete)
    const resumedWrap = step(accepted)
    const resumedProvider = script(resumedFinish, resumedWrap)
    const { application: reopened } = await app(resumedProvider.stream, rootDir)
    expect(await readGoal(reopened, completedId)).toEqual(completed)
    expect((await readGoal(reopened, activeId))?.status).toBe("active")
    expect(reopened.threadManager.getThread(activeId)).toBeUndefined()
    expect(resumedProvider.requests).toHaveLength(0)
    await reopened.threadManager.resumeThread(activeId)
    await resumedWrap.entered.promise
    await idle(reopened, activeId)
    expect((await readGoal(reopened, activeId))?.status).toBe("complete")
  })

  it("continues an active goal after recovering an already accepted queued input", async () => {
    const original = step(final("Original queued task finished"))
    const provider = script(original)
    const { application, rootDir } = await app(provider.stream)
    const sessionId = await createSession(application)
    const input = {
      submissionId: "request_recovered_queue",
      content: inputFixture([{ type: "text", text: "Original queued task" }]),
    }
    body(
      await application.handlers.queueInput({
        sessionId,
        requestId: input.submissionId,
        content: input.content,
      }),
    )
    await original.entered.promise
    await idle(application, sessionId)
    const goal = body(
      await application.goals.set({
        sessionId,
        objective: "Continue once queued user work has been recovered",
        status: "paused",
      }),
    ).goal
    await close(application)

    // Recreate the durable crash checkpoint: the user Turn has completed with
    // an active goal, but its accepted queue row has not yet been removed.
    const goals = new SqliteGoalStore(
      join(rootDir, "sessions", "sessions.sqlite"),
    )
    goals.save({ ...goal, status: "active" })
    goals.close()
    const queue = new InputQueue(join(rootDir, "sessions", "sessions.sqlite"))
    queue.enqueue(sessionId, input)
    queue.close()

    const wrap = step(accepted)
    const resumedProvider = script(step(complete), wrap)
    const { application: reopened } = await app(resumedProvider.stream, rootDir)
    await reopened.threadManager.resumeThread(sessionId)
    await vi.waitFor(() => {
      expect(resumedProvider.requests).toHaveLength(2)
    })
    await idle(reopened, sessionId)
    expect(
      body(await reopened.handlers.listQueuedInputs({ sessionId })).items,
    ).toHaveLength(0)
    expect((await readGoal(reopened, sessionId))?.status).toBe("complete")
    const stored = await reopened.threadStore.readThread(sessionId)
    expect(
      stored?.rollout.filter(
        ({ item }) =>
          item.type === "turn_started" && item.turnId === input.submissionId,
      ),
    ).toHaveLength(1)
  })

  it("rejects a stale model completion after the user replaces the goal", async () => {
    const release = deferred<void>()
    const oldCompletion = step(complete, release)
    const finishRelease = deferred<void>()
    const finalOldTurn = step(final("The old turn is over"), finishRelease)
    const provider = script(oldCompletion, finalOldTurn)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    const original = body(
      await application.goals.set({
        sessionId,
        objective: "Original objective",
      }),
    ).goal
    await oldCompletion.entered.promise
    body(await application.goals.clear({ sessionId }))
    const replacement = body(
      await application.goals.set({
        sessionId,
        objective: "New objective",
      }),
    ).goal
    expect(replacement.id).not.toBe(original.id)
    release.resolve()
    await finalOldTurn.entered.promise
    expect(await readGoal(application, sessionId)).toMatchObject({
      id: replacement.id,
      status: "active",
      objective: "New objective",
    })
    body(await application.goals.set({ sessionId, status: "paused" }))
    finishRelease.resolve()
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.id).toBe(replacement.id)
  })

  it("preserves the paused goal identity and usage through undo and explicit resume", async () => {
    const first = step(final("Original answer"))
    const finish = step(complete)
    const wrap = step(accepted)
    const provider = script(first, finish, wrap)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    const admitted = body(
      await application.handlers.admitInput({
        sessionId,
        requestId: "request_fork_source",
        content: inputFixture([
          { type: "text" as const, text: "Original task" },
        ]),
      }),
    )
    if (!("inputId" in admitted))
      throw new Error("Expected idle input to start a Turn.")
    await first.entered.promise
    await idle(application, sessionId)
    body(
      await application.goals.set({
        sessionId,
        objective: "Carry the goal through undo",
        status: "paused",
      }),
    )
    const sourceGoal = await readGoal(application, sessionId)
    const reverted = body(
      await application.handlers.revertSession({
        sessionId,
        atInputId: admitted.inputId,
        reason: "undo",
      }),
    )
    const revertedId = reverted.session.id
    expect(revertedId).toBe(sessionId)
    const goalAfterUndo = await readGoal(application, revertedId)
    expect(goalAfterUndo).toMatchObject({
      threadId: revertedId,
      objective: sourceGoal?.objective,
      status: "paused",
      tokensUsed: sourceGoal?.tokensUsed,
    })
    expect(goalAfterUndo).toEqual(sourceGoal)
    expect(provider.requests).toHaveLength(1)
    body(
      await application.goals.set({
        sessionId: revertedId,
        status: "active",
      }),
    )
    await wrap.entered.promise
    await idle(application, revertedId)
    expect((await readGoal(application, revertedId))?.status).toBe("complete")
    expect((await readGoal(application, sessionId))?.id).toBe(sourceGoal?.id)
  })
  it("stops after three empty automatic turns", async () => {
    const last = step(final(""))
    const provider = script(step(final("")), step(final("")), last)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Make progress",
      }),
    )
    await last.entered.promise
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.status).toBe("blocked")
    expect(provider.requests).toHaveLength(3)
  })

  it("preserves a refused completion and blocks the goal without retrying", async () => {
    const refusal = step({
      stopReason: "content_filter",
      content: [{ type: "text", text: "Cannot help with that request." }],
    })
    const provider = script(refusal)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Request rejected by the provider",
      }),
    )
    await refusal.entered.promise
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.status).toBe("blocked")
    expect(provider.requests).toHaveLength(1)
    const stored = await application.threadStore.readThread(sessionId)
    const completed = stored?.rollout.find(
      ({ item }) => item.type === "turn_completed",
    )?.item
    expect(completed).toMatchObject({
      type: "turn_completed",
      outcome: "completed",
      completion: { reason: "refused" },
    })
    expect(
      application.threadManager.getThread(sessionId)?.agentStatus,
    ).toMatchObject({
      completed: "Cannot help with that request.",
      reason: "refused",
    })
  })

  it("preserves the partial answer and blocks after output recovery is exhausted", async () => {
    const first = step({
      stopReason: "length",
      content: [{ type: "text", text: "One" }],
    })
    const second = step({
      stopReason: "length",
      content: [{ type: "text", text: " two" }],
    })
    const last = step({
      stopReason: "length",
      content: [{ type: "text", text: " three" }],
    })
    const provider = script(first, second, last)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Produce the requested answer",
      }),
    )
    await last.entered.promise
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.status).toBe("blocked")
    expect(provider.requests).toHaveLength(3)
    const stored = await application.threadStore.readThread(sessionId)
    expect(
      stored?.rollout.filter(({ item }) => item.type === "turn_started"),
    ).toHaveLength(1)
    const completed = stored?.rollout.find(
      ({ item }) => item.type === "turn_completed",
    )?.item
    expect(completed).toMatchObject({
      type: "turn_completed",
      outcome: "completed",
      completion: { reason: "truncated" },
    })
    expect(
      stored?.rollout.flatMap(({ item }) =>
        item.type === "response_item" && item.item.item.role === "assistant"
          ? item.item.item.content.flatMap((part) =>
              part.type === "text" ? [part.text] : [],
            )
          : [],
      ),
    ).toEqual(["One", " two", " three"])
    expect(
      application.threadManager.getThread(sessionId)?.agentStatus,
    ).toMatchObject({ completed: "One two three", reason: "truncated" })
  })

  it("never starts review after the worker spends the remaining budget", async () => {
    const provider = script(
      step({ ...complete, usage: { inputTokens: 7, outputTokens: 3 } }),
    )
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Finish this task",
        tokenBudget: 10,
      }),
    )
    await vi.waitFor(() => expect(provider.requests).toHaveLength(1))
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "budget_limited",
      tokensUsed: 10,
    })
    expect(provider.requests).toHaveLength(1)
  })

  it("charges a real descendant's uncached usage to the active root goal", async () => {
    const childEntered = deferred<void>()
    const rootWaiting = deferred<void>()
    const releaseRoot = deferred<void>()
    const { application } = await app(async function* (request) {
      const child = request.messages.some(
        (message) =>
          message.role === "user" &&
          message.context === undefined &&
          message.content.some(
            (part) =>
              part.type === "text" && part.text === "Inspect the child task",
          ),
      )
      if (child) {
        childEntered.resolve()
        yield {
          type: "response",
          response: final("Child findings", {
            inputTokens: 80,
            cacheReadInputTokens: 50,
            outputTokens: 7,
          }),
        }
      } else if (request.messages.some((message) => message.role === "tool")) {
        rootWaiting.resolve()
        await releaseRoot.promise
        yield { type: "response", response: final("Root progress") }
      } else {
        yield {
          type: "response",
          response: {
            stopReason: "tool_use",
            content: [
              {
                type: "tool_call",
                id: "spawn_child",
                name: "spawn_agent",
                input: {
                  task_name: "survey",
                  message: "Inspect the child task",
                },
              },
            ],
            usage: {
              inputTokens: 10,
              cacheReadInputTokens: 5,
              outputTokens: 5,
            },
          },
        }
      }
    })
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Delegate and inspect the result",
      }),
    )
    await Promise.all([childEntered.promise, rootWaiting.promise])
    const childId = (await application.threadStore.listThreadIds()).find(
      (id) => id !== sessionId,
    )
    expect(childId).toBeDefined()
    await idle(application, childId ?? "")
    expect(
      await application.goals.set({
        sessionId: childId,
        objective: "Do not give a child its own goal",
        status: "paused",
      }),
    ).toMatchObject({ ok: false, error: { code: "conflict" } })
    expect((await readGoal(application, sessionId))?.tokensUsed).toBe(47)
    body(await application.goals.set({ sessionId, status: "paused" }))
    releaseRoot.resolve()
    await idle(application, sessionId)
    expect(await readGoal(application, childId ?? "")).toBeNull()
    expect((await readGoal(application, sessionId))?.tokensUsed).toBe(47)
  })

  it("keeps the active goal and usage after undo but defers continuation until new user input", async () => {
    const first = step(final("Original answer"))
    const active = step(final("Interrupted by undo"), deferred<void>())
    const wrap = step(accepted)
    const provider = script(
      first,
      step(
        final("Progress before undo", {
          inputTokens: 30,
          cacheReadInputTokens: 10,
          outputTokens: 5,
        }),
      ),
      step(more),
      active,
      step(complete),
      wrap,
    )
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    const admitted = body(
      await application.handlers.admitInput({
        sessionId,
        requestId: "request_fork_active",
        content: inputFixture([
          { type: "text" as const, text: "Original user task" },
        ]),
      }),
    )
    if (!("inputId" in admitted))
      throw new Error("Expected idle input to start a Turn.")
    await first.entered.promise
    await idle(application, sessionId)
    body(
      await application.goals.set({
        sessionId,
        objective: "Continue on the selected branch",
      }),
    )
    await active.entered.promise
    const originalActor = application.threadManager.getThread(sessionId)
    const originalGoal = await readGoal(application, sessionId)
    expect(originalGoal).toMatchObject({ status: "active", tokensUsed: 25 })
    const reverted = body(
      await application.handlers.revertSession({
        sessionId,
        atInputId: admitted.inputId,
        reason: "undo",
      }),
    )
    const revertedId = reverted.session.id
    expect(revertedId).toBe(sessionId)
    expect(originalActor?.status).toBe("shutdown")
    expect(application.threadManager.getThread(sessionId)).not.toBe(
      originalActor,
    )
    const revertedGoal = await readGoal(application, sessionId)
    expect(revertedGoal).toEqual({
      ...originalGoal,
      timeUsedSeconds: expect.any(Number),
      updatedAt: expect.any(String),
    })
    expect(revertedGoal?.timeUsedSeconds).toBeGreaterThanOrEqual(
      originalGoal?.timeUsedSeconds ?? 0,
    )
    expect(provider.requests).toHaveLength(4)
    body(
      await application.handlers.admitInput({
        sessionId: revertedId,
        requestId: "request_fork_continue",
        content: inputFixture([
          { type: "text" as const, text: "Continue this branch" },
        ]),
      }),
    )
    await wrap.entered.promise
    await idle(application, revertedId)
    expect((await readGoal(application, revertedId))?.status).toBe("complete")
    expect((await readGoal(application, sessionId))?.id).toBe(originalGoal?.id)
    expect(provider.requests).toHaveLength(6)
  })

  it("preempts the old objective and completes only after the updated developer context is delivered", async () => {
    const release = deferred<void>()
    const first = step(complete, release)
    const finishRelease = deferred<void>()
    const finish = step(final("Updated objective achieved"), finishRelease)
    const wrap = step(accepted)
    const provider = script(first, finish, wrap)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Original objective",
      }),
    )
    const active = await first.entered.promise
    body(
      await application.goals.set({
        sessionId,
        objective: "Updated objective",
      }),
    )
    // Updating the objective steers the current turn. The old response must
    // abort without releasing its gate or submitting stale evidence.
    const request = await finish.entered.promise
    expect(active.signal?.aborted).toBe(true)
    expect((await readGoal(application, sessionId))?.status).toBe("active")
    finishRelease.resolve()
    await wrap.entered.promise
    await idle(application, sessionId)
    expect(
      request.messages.some(
        (message) =>
          message.role === "developer" &&
          message.context?.type === "goal" &&
          message.content.some((part) =>
            part.text.includes("Updated objective"),
          ),
      ),
    ).toBe(true)
    const stored = await application.threadStore.readThread(sessionId)
    expect(JSON.stringify((await wrap.entered.promise).messages)).toContain(
      "Updated objective",
    )
    expect(
      stored?.rollout.filter(({ item }) => item.type === "turn_started"),
    ).toHaveLength(1)
    expect(
      body(await application.handlers.readSession({ sessionId })).session.counts
        .inputs,
    ).toBe(0)
    expect((await readGoal(application, sessionId))?.status).toBe("complete")
  })

  it("carries fractional work across turns and excludes paused time", async () => {
    const firstRelease = deferred<void>()
    const secondRelease = deferred<void>()
    const finishRelease = deferred<void>()
    const first = step(final("First progress"), firstRelease)
    const second = step(final("Second progress"), secondRelease)
    const finish = step(complete, finishRelease)
    const wrap = step(accepted)
    const provider = script(first, step(more), second, finish, wrap)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    body(
      await application.goals.set({
        sessionId,
        objective: "Accumulate work time",
      }),
    )
    await first.entered.promise
    now += 600
    firstRelease.resolve()
    await second.entered.promise
    now += 600
    body(await application.goals.set({ sessionId, status: "paused" }))
    now += 5_000
    secondRelease.resolve()
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.timeUsedSeconds).toBe(1)
    body(await application.goals.set({ sessionId, status: "active" }))
    await finish.entered.promise
    now += 900
    finishRelease.resolve()
    await wrap.entered.promise
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.timeUsedSeconds).toBe(2)
  })

  it("drops an obsolete verdict even when an objective edit keeps the goal id", async () => {
    const stale = step(accepted, deferred<void>())
    const current = step(accepted)
    const provider = script(
      step(final("First submission")),
      stale,
      step(final("New submission")),
      current,
    )
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    const original = body(
      await application.goals.set({ sessionId, objective: "First objective" }),
    ).goal
    const inFlight = await stale.entered.promise
    body(await application.goals.set({ sessionId, objective: "New objective" }))
    expect(inFlight.signal?.aborted).toBe(true)
    const review = await current.entered.promise
    expect(JSON.stringify(review.messages)).not.toContain("First submission")
    await idle(application, sessionId)
    expect(await readGoal(application, sessionId)).toMatchObject({
      id: original.id,
      status: "complete",
      reviews: [{ response: "New submission" }],
    })
  })

  it("cancels an in-flight review on pause without committing a stale result", async () => {
    const review = step(accepted, deferred<void>())
    const provider = script(step(complete), review)
    const { application } = await app(async function* (request) {
      if (request.system[0]?.id === "goal-review")
        request.onUsageSnapshot?.({
          inputTokens: 11,
          outputTokens: 3,
          cacheReadInputTokens: 5,
        })
      yield* provider.stream(request)
    })
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Review the change",
      }),
    )
    const request = await review.entered.promise
    expect((await readGoal(application, sessionId))?.reviewing).toBe(true)
    body(await application.goals.set({ sessionId, status: "paused" }))
    expect(request.signal?.aborted).toBe(true)
    await idle(application, sessionId)
    const paused = await readGoal(application, sessionId)
    expect(paused?.status).toBe("paused")
    expect(paused?.reviews).toBeUndefined()
    expect(paused?.tokensUsed).toBe(9)
    expect(paused?.reviewing).toBeUndefined()
    expect(provider.requests).toHaveLength(2)
  })

  it("stops elapsed accounting when the thread closes while preserving its active goal", async () => {
    const first = step(final("Interrupted on close"), deferred<void>())
    const provider = script(first)
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    let now = Date.now()
    vi.spyOn(Date, "now").mockImplementation(() => now)
    body(
      await application.goals.set({
        sessionId,
        objective: "Resume after reopening",
      }),
    )
    await first.entered.promise
    now += 1_500
    body(await application.handlers.closeSession({ sessionId }))
    expect(application.threadManager.getThread(sessionId)).toBeUndefined()
    now += 10_000
    expect(await readGoal(application, sessionId)).toMatchObject({
      status: "active",
      timeUsedSeconds: 1,
    })
    expect(provider.requests).toHaveLength(1)
  })

  it.each([
    ["false", "blocked"],
    ["true", "complete"],
  ] as const)("uses the exit status of %s for unchanged-answer progress", async (cmd, status) => {
    const attempts = [1, 2, 3].flatMap((index) => [
      step({
        stopReason: "tool_use",
        content: [
          {
            type: "tool_call",
            id: `run_${index}`,
            name: "exec_command",
            input: { cmd },
          },
        ],
      }),
      step(final("Still checking.")),
      step(
        final(
          JSON.stringify({
            verdict: "continue",
            reason: `Verify item ${index}.`,
          }),
        ),
      ),
    ])
    const provider = script(...attempts, step(complete), step(accepted))
    const { application } = await app(provider.stream)
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Verify the result",
      }),
    )
    await expect
      .poll(async () => (await readGoal(application, sessionId))?.status)
      .toBe(status)
    expect(provider.requests).toHaveLength(status === "complete" ? 11 : 9)
  })

  it("blocks after three turns whose commands cannot execute and no tool succeeds", async () => {
    const execute: ModelResponse = {
      stopReason: "tool_use",
      content: [
        {
          type: "tool_call",
          id: "run_command",
          name: "exec_command",
          input: { cmd: "true" },
        },
      ],
    }
    const last = step(final("Execution remains unavailable"))
    const provider = script(
      step(execute),
      step(final("First execution attempt failed")),
      step(more),
      step(execute),
      step(final("Second execution attempt failed")),
      step(more),
      step(execute),
      last,
      step(
        final(
          JSON.stringify({
            verdict: "continue",
            reason: "Check a different command.",
          }),
        ),
      ),
    )
    const { application } = await app(provider.stream, undefined, {
      commandEnvironment: async () => ({
        shell: "invalid\0shell",
        env: {},
        warnings: [],
      }),
      probe: async () => "ready",
      shellName: async () => "missing-shell",
      shellSnapshot: async () => undefined,
    })
    const sessionId = await createSession(application)
    body(
      await application.goals.set({
        sessionId,
        objective: "Run the requested command",
      }),
    )
    await last.entered.promise
    await idle(application, sessionId)
    expect((await readGoal(application, sessionId))?.status).toBe("blocked")
    expect(provider.requests).toHaveLength(9)
    const stored = await application.threadStore.readThread(sessionId)
    const failures = stored?.rollout.filter(
      ({ item }) =>
        item.type === "item_completed" &&
        "error" in item.item &&
        item.item.error?.code === "exec_command_failed",
    )
    expect(failures).toHaveLength(3)
  })
})
