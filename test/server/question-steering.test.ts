import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { ModelStopReason, type StreamFn } from "../../src/runtime/models/model.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import {
  createElicitationBroker,
  createSessionInteractions,
} from "../../src/server/user-interactions.ts"
import { inputFixture } from "../fixtures/user-input.ts"

const ask = {
  stopReason: ModelStopReason.ToolUse,
  content: [
    {
      type: "tool_call" as const,
      id: "ask_location",
      name: "request_user_input_async",
      input: {
        questions: [{ title: "Where?", options: ["Workspace", "Downloads"] }],
      },
    },
  ],
}
const done = {
  stopReason: ModelStopReason.EndTurn,
  content: [{ type: "text" as const, text: "Done" }],
}

it.each([
  "boundary",
  "reordered",
] as const)("delivers a %s answer once without interrupting sampling and replays it after restart", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-question-active-"))
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const consumed = Promise.withResolvers<void>()
  let calls = 0
  let sampling: AbortSignal | undefined
  const observed: string[] = []
  const stream: StreamFn = async function* (request) {
    calls++
    if (calls === 2) {
      entered.resolve()
      sampling = request.signal
      await release.promise
    }
    if (calls === 3) {
      consumed.resolve()
      observed.push(
        ...request.messages.flatMap((message) =>
          message.role === "user"
            ? message.content.flatMap((block) =>
                block.type === "text" && block.text.startsWith("Where?")
                  ? [block.text]
                  : [],
              )
            : [],
        ),
      )
    }
    yield { type: "response", response: calls === 1 ? ask : done }
  }
  const options = {
    rootDir: join(root, "state"),
    workspace: root,
    userConfigPath: join(root, "config.toml"),
    provider: "faux",
    model: "scripted",
    stream,
  }
  let app = await createYakitoriApplication(options)
  const broker = createElicitationBroker()
  try {
    const created = await app.handlers.createSession({})
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    await app.handlers.admitInput({
      sessionId,
      requestId: "initial",
      content: inputFixture([{ type: "text", text: "Ask me" }]),
    })
    await entered.promise
    const service = createSessionInteractions(
      app.threadStore,
      app.handlers,
      broker,
    )
    const delayedService = createSessionInteractions(
      app.threadStore,
      {
        async admitQuestionAnswer(input) {
          // Delay this specific caller, regardless of readThread completion
          // order, until the other caller's steer has been consumed.
          await consumed.promise
          return app.handlers.admitQuestionAnswer(input)
        },
      },
      broker,
    )
    const params = {
      sessionId,
      toolCallId: "ask_location",
      answers: ["Workspace"],
    }
    const pending = (mode === "reordered" ? delayedService : service).answer(
      params,
    )
    const retry = await service.answer(params)
    expect(sampling?.aborted).toBe(false)
    if (mode === "reordered") release.resolve()
    const first = await pending
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.error.message)
    const identity = {
      requestId: first.value.requestId,
      turnId: "initial",
      content: inputFixture([{ type: "text", text: "Where?\nWorkspace" }]),
    }
    // Pending steering and consumed replay share delivery identity, but only
    // replay has an inputId. Neither response order implies consumption order.
    expect(retry).toMatchObject({ ok: true, value: identity })
    if (mode === "boundary") {
      expect(first.value).not.toHaveProperty("inputId")
      if (retry.ok) expect(retry.value).not.toHaveProperty("inputId")
    }
    if (mode === "reordered") {
      expect(first.value).toHaveProperty("inputId", expect.any(String))
      if (retry.ok) expect(retry.value).not.toHaveProperty("inputId")
    }
    expect(first.value).toMatchObject(identity)
    expect(
      await service.answer({ ...params, answers: ["Downloads"] }),
    ).toMatchObject({ ok: false })
    release.resolve()
    await vi.waitFor(() =>
      expect(app.threadManager.getThread(sessionId)?.status).toBe("idle"),
    )
    expect(observed).toEqual(["Where?\nWorkspace"])
    const recorded = await service.answer(params)
    expect(recorded).toMatchObject({ ok: true, value: identity })
    const stored = await app.threadStore.readThread(sessionId)
    expect(
      stored?.rollout.filter(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.submissionMetadata?.metadata?.userQuestionId ===
            "ask_location",
      ),
    ).toHaveLength(1)
    const answer = stored?.rollout.find(
      ({ item }) =>
        item.type === "response_item" &&
        item.item.submissionMetadata?.metadata?.userQuestionId ===
          "ask_location",
    )?.item
    if (answer?.type !== "response_item") throw new Error("Missing answer")
    expect(recorded).toMatchObject({
      ok: true,
      value: { ...identity, inputId: answer.item.id },
    })
    for (const result of [first, retry]) {
      if (result.ok && "inputId" in result.value)
        expect(result.value.inputId).toBe(answer.item.id)
    }
    await app.close()
    app = await createYakitoriApplication(options)
    expect(
      await createSessionInteractions(
        app.threadStore,
        app.handlers,
        broker,
      ).answer(params),
    ).toEqual(recorded)
    expect(calls).toBe(3)
  } finally {
    release.resolve()
    broker.close()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("rejects a late answer when a different task wins admission, even once idle", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-question-late-"))
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  let sampling: AbortSignal | undefined
  const stream: StreamFn = async function* (request) {
    if (++calls === 3) {
      sampling = request.signal
      entered.resolve()
      await release.promise
    }
    yield { type: "response", response: calls === 1 ? ask : done }
  }
  const app = await createYakitoriApplication({
    rootDir: join(root, "state"),
    workspace: root,
    userConfigPath: join(root, "config.toml"),
    provider: "faux",
    model: "scripted",
    stream,
  })
  const broker = createElicitationBroker()
  try {
    const created = await app.handlers.createSession({})
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const send = (text: string) =>
      app.handlers.admitInput({
        sessionId,
        requestId: text,
        content: inputFixture([{ type: "text", text }]),
      })
    await send("initial")
    const idle = () =>
      vi.waitFor(() =>
        expect(app.threadManager.getThread(sessionId)?.status).toBe("idle"),
      )
    await idle()
    const delayed = createSessionInteractions(
      app.threadStore,
      {
        async admitQuestionAnswer(input) {
          await send("unrelated")
          await entered.promise
          return app.handlers.admitQuestionAnswer(input)
        },
      },
      broker,
    )
    const params = {
      sessionId,
      toolCallId: "ask_location",
      answers: ["Workspace"],
    }
    expect(await delayed.answer(params)).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    })
    expect(sampling?.aborted).toBe(false)
    release.resolve()
    await idle()
    const service = createSessionInteractions(
      app.threadStore,
      app.handlers,
      broker,
    )
    expect(await service.answer(params)).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    })
    expect(calls).toBe(3)
  } finally {
    release.resolve()
    broker.close()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})

it("hands an answer across a finishing turn without a busy rejection", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-question-finishing-"))
  const finishing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const stream: StreamFn = async function* () {
    calls++
    yield { type: "response", response: calls === 1 ? ask : done }
  }
  const app = await createYakitoriApplication({
    rootDir: join(root, "state"),
    workspace: root,
    userConfigPath: join(root, "config.toml"),
    provider: "faux",
    model: "scripted",
    stream,
  })
  const broker = createElicitationBroker()
  const append = app.threadStore.appendItems.bind(app.threadStore)
  vi.spyOn(app.threadStore, "appendItems").mockImplementation(
    async (threadId, items) => {
      if (
        items.some(
          (item) => item.type === "turn_completed" && item.turnId === "initial",
        )
      ) {
        finishing.resolve()
        await release.promise
      }
      return append(threadId, items)
    },
  )
  try {
    const created = await app.handlers.createSession({})
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    await app.handlers.admitInput({
      sessionId,
      requestId: "initial",
      content: inputFixture([{ type: "text", text: "Ask me" }]),
    })
    await finishing.promise
    const thread = app.threadManager.getThread(sessionId)
    if (!thread) throw new Error("Missing session")
    const route = vi.spyOn(thread, "startOrSteer")
    const result = createSessionInteractions(
      app.threadStore,
      app.handlers,
      broker,
    ).answer({ sessionId, toolCallId: "ask_location", answers: ["Workspace"] })
    await vi.waitFor(() => expect(route).toHaveBeenCalledTimes(1))
    expect(await route.mock.results[0]?.value).toMatchObject({
      type: "not_submitted",
      reason: "turn_finishing",
    })
    release.resolve()
    expect(await result).toMatchObject({ ok: true })
    await vi.waitFor(() => expect(thread.status).toBe("idle"))
    expect(calls).toBe(3)
    const stored = await app.threadStore.readThread(sessionId)
    expect(
      stored?.rollout.filter(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.submissionMetadata?.metadata?.userQuestionId ===
            "ask_location",
      ),
    ).toHaveLength(1)
  } finally {
    release.resolve()
    broker.close()
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
