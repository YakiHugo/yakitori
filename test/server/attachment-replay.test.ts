import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { ModelStopReason } from "../../src/runtime/models/model.ts"
import {
  createYakitoriApplication,
  type YakitoriApplication,
} from "../../src/server/application.ts"
import { inputFixture } from "../fixtures/user-input.ts"

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC",
  "base64",
)

describe("attachment admission reconciliation", () => {
  it("keeps a rejected exec draft retryable and its admitted bytes readable across restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-exec-attachment-"))
    const gate = Promise.withResolvers<void>()
    let calls = 0
    const open = () =>
      createYakitoriApplication({
        rootDir: join(root, "state"),
        workspace: root,
        userConfigPath: join(root, "config.toml"),
        provider: "faux",
        model: "faux-test",
        async *stream() {
          if (++calls === 1) await gate.promise
          yield {
            type: "response",
            response: {
              stopReason: ModelStopReason.EndTurn,
              content: [{ type: "text", text: "done" }],
            },
          }
        },
      })
    let app = await open()
    try {
      const created = await app.handlers.createSession({})
      if (!created.ok) throw new Error(created.error.message)
      const sessionId = created.value.session.id
      const [draft] = await app.rolloutAssets.importAttachmentBytes(
        "draft_upload_exec",
        "upload",
        [{ name: "image.png", data: png }],
      )
      if (!draft) throw new Error("Missing imported draft")
      const request = {
        sessionId,
        requestId: "request_exec",
        approvalMode: "noninteractive-deny",
        content: inputFixture([{ type: "image", ...draft }]),
      }
      const busy = await app.handlers.admitInput({
        sessionId,
        requestId: "request_busy",
        content: inputFixture([{ type: "text", text: "hold" }]),
      })
      if (!busy.ok) throw new Error(busy.error.message)
      await expect.poll(() => calls).toBe(1)
      expect(await app.handlers.execSession?.(request)).toMatchObject({
        ok: false,
        error: { details: { reason: "session_busy" } },
      })
      expect(await app.rolloutAssets.read(draft.file)).toEqual(png)
      await expect(
        app.rolloutAssets.read({
          rolloutId: sessionId,
          path: "attachments/requests/request_exec/1.png",
        }),
      ).rejects.toMatchObject({ code: "ENOENT" })
      gate.resolve()
      await expect.poll(() => app.threadManager.runningTurnCount).toBe(0)
      const submitted = await app.handlers.execSession?.(request)
      if (!submitted?.ok) throw new Error(submitted?.error.message)
      await expect.poll(() => app.threadManager.runningTurnCount).toBe(0)
      await app.close()
      app = await open()
      const history = await app.threadStore.readThread(sessionId)
      const input = history?.rollout.find(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.turnId === submitted.value.turnId &&
          item.item.item.role === "user",
      )?.item
      if (input?.type !== "response_item" || input.item.item.role !== "user")
        throw new Error("Missing exec input")
      const image = input.item.item.content.find(
        (part) => part.type === "image",
      )
      if (!image?.file) throw new Error("Missing exec image file")
      expect(await app.rolloutAssets.read(image.file)).toEqual(png)
      expect(image.file).toMatchObject({ rolloutId: submitted.value.rolloutId })
      expect(calls).toBe(2)
    } finally {
      gate.resolve()
      await app.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    false,
    true,
  ])("recovers promoted attachments from history after draft cleanup (reopen: %s)", async (reopen) => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-attachment-replay-"))
    let app: YakitoriApplication | undefined
    let modelCalls = 0
    const options = {
      rootDir: join(root, "state"),
      workspace: root,
      userConfigPath: join(root, "config.toml"),
      provider: "faux",
      model: "faux-test",
      async *stream() {
        modelCalls += 1
        yield {
          type: "response" as const,
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text" as const, text: "done" }],
          },
        }
      },
    }
    try {
      app = await createYakitoriApplication(options)
      // Desktop attachments selected before a first send have their own
      // draft rollout; the newly created session copies them on admission.
      const [draft] = await app.rolloutAssets.importAttachmentBytes(
        "draft_before_session",
        "draft_original",
        [{ name: "image.png", data: png }],
      )
      if (draft === undefined) throw new Error("Missing imported draft")
      const created = await app.handlers.createSession({})
      if (!created.ok) throw new Error(created.error.message)
      const request = {
        sessionId: created.value.session.id,
        requestId: "request_original",
        content: inputFixture([
          { type: "text", text: "Explain this image" },
          { type: "image", ...draft },
        ]),
      }
      const submitted = await app.handlers.admitInput(request)
      if (!submitted.ok) throw new Error(submitted.error.message)
      await vi.waitFor(() =>
        expect(app?.threadManager.runningTurnCount).toBe(0),
      )
      await vi.waitFor(async () => {
        await expect(app?.rolloutAssets.read(draft.file)).rejects.toMatchObject(
          { code: "ENOENT" },
        )
      })
      if (reopen) {
        await app.close()
        app = await createYakitoriApplication(options)
      }
      // A lost response is reconciled from history using its original ID.
      const replayed = await app.handlers.admitInput(request)
      expect(replayed).toMatchObject({ ok: false, error: { code: "conflict" } })
      const history = await app.handlers.listCompletedTurns({
        sessionId: request.sessionId,
        view: "summary",
        limit: 100,
      })
      if (!history.ok) throw new Error(history.error.message)
      if (history.value.view !== "summary")
        throw new Error("Expected turn summaries")
      expect(
        history.value.turns
          .flatMap((turn) => turn.events)
          .filter((event) => event.type === "input.admitted"),
      ).toEqual([
        expect.objectContaining({
          data: expect.objectContaining({
            requestId: request.requestId,
            content: submitted.value.content,
          }),
        }),
      ])
      expect(modelCalls).toBe(1)
      const changedText = await app.handlers.admitInput({
        ...request,
        content: inputFixture([
          { type: "text", text: "Different input" },
          { type: "image", ...draft },
        ]),
      })
      expect(changedText).toMatchObject({
        ok: false,
        error: { code: "conflict" },
      })
      const changed = Buffer.concat([
        png,
        Buffer.from("different source bytes"),
      ])
      const [replacement] = await app.rolloutAssets.importAttachmentBytes(
        "draft_replacement",
        "different_source",
        [{ name: "image.png", data: changed }],
      )
      if (replacement === undefined)
        throw new Error("Missing replacement draft")
      const changedImage = await app.handlers.admitInput({
        ...request,
        content: inputFixture([
          { type: "text", text: "Explain this image" },
          { type: "image", ...replacement },
        ]),
      })
      expect(changedImage).toMatchObject({
        ok: false,
        error: { code: "conflict" },
      })
      const [accepted] = submitted.value.content.attachments
      if (accepted === undefined) throw new Error("Missing accepted media")
      expect(await app.rolloutAssets.read(accepted.file)).toEqual(png)
      expect(await app.rolloutAssets.read(replacement.file)).toEqual(changed)
      expect(modelCalls).toBe(1)
    } finally {
      await app?.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

it.each([
  false,
  true,
])("rejects corrupt draft pixels before admission and preserves the draft for correction (same rollout: %s)", async (sameRollout) => {
  const root = await mkdtemp(
    join(tmpdir(), "yakitori-invalid-image-admission-"),
  )
  let app: YakitoriApplication | undefined
  let modelCalls = 0
  try {
    app = await createYakitoriApplication({
      rootDir: join(root, "state"),
      workspace: root,
      userConfigPath: join(root, "config.toml"),
      provider: "faux",
      model: "faux-test",
      async *stream() {
        modelCalls += 1
        yield {
          type: "response" as const,
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text" as const, text: "done" }],
          },
        }
      },
    })
    const created = await app.handlers.createSession({})
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const rolloutId = (await app.threadStore.readThread(sessionId))?.metadata
      .rolloutId
    if (!rolloutId) throw new Error("Missing rollout")
    const [draft] = await app.rolloutAssets.importAttachmentBytes(
      sameRollout ? rolloutId : "draft_corrupt_image",
      "draft_original",
      [{ name: "image.png", data: png }],
    )
    if (!draft) throw new Error("Missing draft")
    const corrupt = Buffer.from(png)
    corrupt.fill(0, 24)
    await writeFile(app.rolloutAssets.resolve(draft.file), corrupt)
    const request = {
      sessionId,
      requestId: "request_corrupt_image",
      content: inputFixture([
        { type: "text", text: "Explain the image" },
        { type: "image", ...draft },
      ]),
    }
    const rejected = await app.handlers.admitInput(request)
    expect(rejected).toMatchObject({
      ok: false,
      error: {
        code: "invalid_input",
        message: expect.stringContaining(
          "Image was not sent: unable to decode image",
        ),
        details: { reason: "invalid_image" },
      },
    })
    expect(modelCalls).toBe(0)
    expect(await app.rolloutAssets.read(draft.file)).toEqual(corrupt)
    // The failed send did not consume the request ID or remove its draft.
    await writeFile(app.rolloutAssets.resolve(draft.file), png)
    const admitted = await app.handlers.admitInput(request)
    expect(admitted.ok).toBe(true)
    await vi.waitFor(() => expect(modelCalls).toBe(1))
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
})
