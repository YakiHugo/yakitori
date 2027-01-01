import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { createUserInput } from "../../src/core/user-input.ts"
import {
  ModelStopReason,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import type { ApplicationResult } from "../../src/server/application-result.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"

function value<T>(result: ApplicationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

it("reopens a side chat after restart and preserves inherited attachments after promotion and parent deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-side-session-"))
  const calls: string[][] = []
  const options = {
    rootDir: join(root, "state"),
    workspace: root,
    userConfigPath: join(root, "config.toml"),
    provider: "openai",
    model: "gpt-test",
    stream: async function* (request) {
      calls.push(request.tools.map((tool) => tool.name))
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "answer" }],
        },
      }
    } satisfies StreamFn,
  }
  let app = await createYakitoriApplication(options)
  try {
    const parent = value(await app.handlers.createSession()).session.id
    value(
      await app.handlers.mateMode({ sessionId: parent, mode: "super_agent" }),
    )
    const pdf = pdfFixture(["Frozen parent document"])
    const [document] = await app.rolloutAssets.importAttachmentBytes(
      parent,
      "original",
      [{ name: "context.pdf", data: pdf }],
    )
    if (document?.mediaType !== "application/pdf") throw new Error("Missing PDF")
    value(
      await app.handlers.admitInput({
        sessionId: parent,
        requestId: "parent",
        modelSelection: { provider: "openai", model: "gpt-5" },
        content: createUserInput(
          "Read [Document 1]",
          [document],
          [{ startOffset: 5, endOffset: 17, attachmentIndex: 0 }],
        ),
      }),
    )
    await vi.waitFor(() =>
      expect(app.threadManager.getThread(parent)?.status).toBe("idle"),
    )
    const anchor = value(await app.handlers.sideAnchor({ sessionId: parent }))
    expect(anchor.throughSeq).toBeGreaterThan(0)
    const draft = {
      sourceSessionId: parent,
      anchor,
      draftId: `session_${crypto.randomUUID()}`,
    }
    const created = await Promise.all([
      app.handlers.forkSide(draft),
      app.handlers.forkSide(draft),
    ])
    expect(created.map(value)).toEqual([
      { sessionId: draft.draftId },
      { sessionId: draft.draftId },
    ])
    const sessionId = draft.draftId
    expect(
      value(await app.handlers.readSession({ sessionId })).session.counts,
    ).toMatchObject({ inputs: 0, turns: 0 })
    expect(
      await app.goals.set({ sessionId, objective: "start a goal" }),
    ).toMatchObject({ ok: false, error: { code: "conflict" } })
    expect(
      await app.handlers.mateMode({ sessionId, mode: "super_agent" }),
    ).toMatchObject({ ok: false, error: { code: "conflict" } })
    value(
      await app.handlers.admitInput({
        sessionId,
        requestId: "question",
        content: createUserInput("sidechatuniqueterm"),
      }),
    )
    await vi.waitFor(() =>
      expect(app.threadManager.getThread(sessionId)?.status).toBe("idle"),
    )
    expect(calls.at(-1)).not.toContain("spawn_agent")
    const findAnswers = async () =>
      value(
        await app.handlers.searchSessionOccurrences({
          sessionId,
          searchTerm: "answer",
        }),
      ).data
    expect((await findAnswers()).map((hit) => hit.turnId)).toEqual(["question"])
    expect(
      value(
        await app.handlers.searchSessions({ searchTerm: "sidechatuniqueterm" }),
      ).data,
    ).toEqual([])
    expect(
      value(await app.handlers.listSessions()).sessions.map((row) => row.id),
    ).toEqual([parent])
    await app.close()
    app = await createYakitoriApplication(options)
    const { sideChats } = value(
      await app.handlers.listSideChats({ sessionId: parent }),
    )
    expect(sideChats).toMatchObject([
      { id: sessionId, running: false, lastTurnStatus: "completed" },
    ])
    expect(
      value(await app.handlers.readSessionSummary({ sessionId: parent }))
        .sideChats,
    ).toEqual(sideChats)
    expect(value(await app.handlers.forkSide(draft)).sessionId).toBe(sessionId)
    expect(
      await app.handlers.deleteSession({
        sessionId: parent,
        scope: { sideChatIds: [], runningIds: [] },
      }),
    ).toMatchObject({ ok: false })
    value(await app.handlers.promoteSession({ sessionId }))
    expect(value(await app.handlers.mateMode({ sessionId }))).toMatchObject({
      available: true,
      mode: "normal",
    })
    expect((await findAnswers()).map((hit) => hit.turnId)).toEqual([
      "parent",
      "question",
    ])
    expect(
      await app.handlers.deleteSession({
        sessionId,
        scope: { parentSessionId: parent, sideChatIds: [], runningIds: [] },
      }),
    ).toMatchObject({ ok: false })
    expect(
      value(
        await app.goals.set({
          sessionId,
          objective: "Check the promoted session",
        }),
      ).goal.status,
    ).toBe("active")
    value(await app.goals.clear({ sessionId }))
    await vi.waitFor(() =>
      expect(app.threadManager.getThread(sessionId)?.status).toBe("idle"),
    )
    expect(
      value(
        await app.handlers.searchSessions({ searchTerm: "sidechatuniqueterm" }),
      ).data.map((row) => row.session.id),
    ).toEqual([sessionId])
    value(await app.handlers.deleteSession({ sessionId: parent }))
    expect(value(await app.handlers.forkSide(draft)).sessionId).toBe(sessionId)
    const history = value(
      await app.handlers.listCompletedTurns({
        sessionId,
        view: "summary",
        limit: 100,
      }),
    )
    if (history.view !== "summary") throw new Error("Expected turn summaries")
    const inherited = history.turns
      .flatMap((turn) => turn.events)
      .find(
        (event) =>
          event.type === "input.admitted" && event.data.requestId === "parent",
      )
    if (
      inherited?.type !== "input.admitted" ||
      !inherited.data.content.attachments[0]
    )
      throw new Error("Missing inherited document")
    expect(
      await app.rolloutAssets.read(inherited.data.content.attachments[0].file),
    ).toEqual(pdf)
    value(
      await app.handlers.admitInput({
        sessionId,
        requestId: "promoted",
        content: createUserInput("Check my tools"),
      }),
    )
    await vi.waitFor(() =>
      expect(app.threadManager.getThread(sessionId)?.status).toBe("idle"),
    )
    expect(calls.at(-1)).toContain("spawn_agent")
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
