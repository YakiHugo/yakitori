import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import type { Server as HttpServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createRolloutAssets } from "../../src/core/rollout-assets.ts"
import { PersistContext } from "../../src/core/thread-store.ts"
import {
  createYakitoriApplication,
  type YakitoriApplication,
} from "../../src/server/application.ts"
import type { ApplicationResult } from "../../src/server/application-result.ts"
import { pngImageBytes } from "../fixtures/images.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { requireStoredAssetSource } from "../support/asset-source.ts"
import {
  createFauxProvider,
  readRequestAsset,
} from "../support/faux-provider.ts"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

describe("rollout asset lineage", () => {
  it("keeps physical rollout ownership distinct from the logical Thread id", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-physical-rollout-"))
    const workspace = await mkdtemp(
      join(tmpdir(), "yakitori-physical-rollout-work-"),
    )
    cleanups.push(async () => {
      await rm(rootDir, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    })
    const options = {
      rootDir,
      workspace,
      userConfigPath: join(rootDir, "config.toml"),
    }
    const initial = await createYakitoriApplication({
      ...options,
      stream: createFauxProvider([]).stream,
    })
    const created = await initial.handlers.createSession()
    expectOk(created)
    const threadId = created.value.session.id
    const sessionStoreRoot = initial.sessionStoreRoot
    await initial.threadStore.persistThread(threadId, PersistContext.TurnStart)
    await initial.close()

    const assetStore = await openTestSqliteThreadStore(sessionStoreRoot)
    await assetStore.resumeThread(threadId)
    await assetStore.appendItems(threadId, [
      { type: "turn_started", turnId: "discard", inputItemId: "input_discard" },
    ])
    await assetStore.shutdownThread(threadId)
    const { thread } = await assetStore.revertThread({
      threadId,
      expectedRolloutId: threadId,
      beforeTurnId: "discard",
    })
    const rolloutId = thread.metadata.rolloutId
    await assetStore.initialize()
    const assets = createRolloutAssets(sessionStoreRoot, {
      withMutationLease: (candidate, mutate) =>
        assetStore.withRolloutAssetMutation(candidate, mutate),
    })
    const retainedCommand = await assets.saveToolFile(
      rolloutId,
      "call_retained",
      "stdout.log",
      new Uint8Array(),
    )
    await writeFile(retainedCommand.path, "physical output")
    const orphanDirectory = join(sessionStoreRoot, "files", "rollout_orphan")
    await mkdir(join(orphanDirectory, "files"), { recursive: true })
    await writeFile(join(orphanDirectory, "files", "orphan.tmp"), "orphan")

    await assetStore.close()
    const application = await createYakitoriApplication({
      ...options,
      stream: createFauxProvider([
        { content: [{ type: "text", text: "done" }] },
      ]).stream,
    })
    try {
      expect(
        (await application.threadStore.readThread(threadId))?.metadata
          .rolloutId,
      ).toBe(rolloutId)
      await expect(
        application.rolloutAssets.read(retainedCommand.reference),
      ).resolves.toEqual(Buffer.from("physical output"))
      await expect(
        stat(join(sessionStoreRoot, "files", "rollout_orphan")),
      ).rejects.toMatchObject({ code: "ENOENT" })

      const imageBytes = pngImageBytes(128)
      const attachments = await application.rolloutAssets.importAttachmentBytes(
        rolloutId,
        "draft_physical_integration",
        [{ name: "screen.png", data: imageBytes }],
      )
      const admitted = await application.handlers.admitInput({
        sessionId: threadId,
        requestId: "request_physical_integration",
        content: inputFixture([
          { type: "text" as const, text: "inspect" },
          ...attachments.map((image) => ({
            type: "image" as const,
            ...image,
          })),
        ]),
      })
      expectOk(admitted)
      await waitForThreadIdle(application, threadId)
      const storedImage = await durableImageFile(application, threadId)
      expect(requireStoredAssetSource(storedImage).rolloutId).toBe(rolloutId)

      const server = application.createHttpServer()
      const baseUrl = await listen(server)
      try {
        const physical = await fetch(
          `${baseUrl}/rollouts/${rolloutId}/assets/${requireStoredAssetSource(storedImage).path}`,
        )
        expect(physical.status).toBe(200)
        expect(Buffer.from(await physical.arrayBuffer())).toEqual(imageBytes)
        expect(
          await fetch(
            `${baseUrl}/rollouts/${threadId}/assets/${requireStoredAssetSource(storedImage).path}`,
          ),
        ).toMatchObject({ status: 404 })
        const log = await fetch(
          `${baseUrl}/rollouts/${rolloutId}/assets/tools/call_retained/stdout.log`,
        )
        expect(log.status).toBe(200)
        expect(await log.text()).toBe(
          await readFile(retainedCommand.path, "utf8"),
        )
        const toolImage = await application.rolloutAssets.saveToolFile(
          rolloutId,
          "call_media",
          "image.png",
          imageBytes,
        )
        const media = await fetch(
          `${baseUrl}/rollouts/${rolloutId}/assets/${toolImage.reference.path}`,
        )
        expect(media.headers.get("content-type")).toBe("image/png")
        expect(Buffer.from(await media.arrayBuffer())).toEqual(imageBytes)
      } finally {
        await closeServer(server)
      }
    } finally {
      await application.close()
    }
  })

  it("retains inherited fork images until the last descendant is deleted", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-lineage-"))
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-lineage-work-"))
    cleanups.push(async () => {
      await rm(rootDir, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    })
    const imageBytes = pngImageBytes(128)
    let inspected: Buffer | undefined
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "source image" }] },
      { content: [{ type: "text", text: "source text" }] },
      { content: [{ type: "text", text: "child" }] },
      { content: [{ type: "text", text: "grandchild" }] },
      {
        async assertRequest(request) {
          const image = request.messages
            .flatMap((message) =>
              message.role === "user" ? message.content : [],
            )
            .find((block) => block.type === "image")
          inspected = await readRequestAsset(request, image?.file)
        },
        content: [{ type: "text", text: "image survived" }],
      },
    ])
    const options = {
      rootDir,
      workspace,
      stream: provider.stream,
      userConfigPath: join(rootDir, "config.toml"),
    }
    const application = await createYakitoriApplication(options)

    const created = await application.handlers.createSession()
    expectOk(created)
    const sourceId = created.value.session.id
    await application.threadStore.persistThread(
      sourceId,
      PersistContext.TurnStart,
    )
    const attachments = await application.rolloutAssets.importAttachmentBytes(
      sourceId,
      "lineage_draft",
      [{ name: "source.png", data: imageBytes }],
    )
    const first = await application.handlers.admitInput({
      sessionId: sourceId,
      requestId: "request_lineage_image",
      content: inputFixture([
        { type: "text" as const, text: "remember" },
        ...attachments.map((image) => ({ type: "image" as const, ...image })),
      ]),
    })
    expectOk(first)
    await waitForThreadIdle(application, sourceId)
    const sourceFile = await durableImageFile(application, sourceId)
    const second = await application.handlers.admitInput({
      sessionId: sourceId,
      requestId: "request_lineage_second",
      content: inputFixture([{ type: "text" as const, text: "fork here" }]),
    })
    expectOk(second)
    await waitForThreadIdle(application, sourceId)

    const child = await application.threadManager.forkThread({
      sourceThreadId: sourceId,
      beforeTurnId: second.value.turnId,
    })
    const childId = child.thread.id
    expect(childId).not.toBe(sourceId)
    const childInput = await application.handlers.admitInput({
      sessionId: childId,
      requestId: "request_lineage_child",
      content: inputFixture([{ type: "text" as const, text: "child input" }]),
    })
    expectOk(childInput)
    await waitForThreadIdle(application, childId)

    const grandchild = await application.threadManager.forkThread({
      sourceThreadId: childId,
      beforeTurnId: childInput.value.turnId,
    })
    const grandchildId = grandchild.thread.id
    expect(grandchildId).not.toBe(childId)
    expectOk(
      await application.handlers.admitInput({
        sessionId: grandchildId,
        requestId: "request_lineage_grandchild",
        content: inputFixture([
          { type: "text" as const, text: "grandchild input" },
        ]),
      }),
    )
    await waitForThreadIdle(application, grandchildId)

    expectOk(await application.handlers.deleteSession({ sessionId: sourceId }))
    expectOk(await application.handlers.deleteSession({ sessionId: childId }))
    await expect(application.rolloutAssets.read(sourceFile)).resolves.toEqual(
      imageBytes,
    )

    const continued = await application.handlers.admitInput({
      sessionId: grandchildId,
      requestId: "request_lineage_continue",
      content: inputFixture([
        { type: "text" as const, text: "use inherited image" },
      ]),
    })
    expectOk(continued)
    await waitForThreadIdle(application, grandchildId)
    expect(provider.callCount).toBe(5)
    expect(inspected).toEqual(imageBytes)

    expectOk(
      await application.handlers.deleteSession({ sessionId: grandchildId }),
    )
    await application.close()

    const restarted = await createYakitoriApplication({
      ...options,
      stream: createFauxProvider([]).stream,
    })
    try {
      await expect(
        stat(join(restarted.sessionStoreRoot, "files", sourceId)),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await restarted.close()
    }
  })

  it("retains a physical rollout's command files while a fork inherits it", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "yakitori-command-lineage-"))
    const workspace = await mkdtemp(
      join(tmpdir(), "yakitori-command-lineage-work-"),
    )
    cleanups.push(async () => {
      await rm(rootDir, { recursive: true, force: true })
      await rm(workspace, { recursive: true, force: true })
    })
    const options = {
      rootDir,
      workspace,
      userConfigPath: join(rootDir, "config.toml"),
    }
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "first" }] },
      { content: [{ type: "text", text: "second" }] },
      { content: [{ type: "text", text: "child" }] },
    ])
    const application = await createYakitoriApplication({
      ...options,
      stream: provider.stream,
    })
    const created = await application.handlers.createSession()
    expectOk(created)
    const sourceId = created.value.session.id
    expectOk(
      await application.handlers.admitInput({
        sessionId: sourceId,
        requestId: "request_command_first",
        content: inputFixture([{ type: "text" as const, text: "first" }]),
      }),
    )
    await waitForThreadIdle(application, sourceId)
    const commandFiles = await application.rolloutAssets.saveToolFile(
      sourceId,
      "call_lineage_output",
      "stdout.log",
      new Uint8Array(),
    )
    await writeFile(commandFiles.path, "durable command output")
    const second = await application.handlers.admitInput({
      sessionId: sourceId,
      requestId: "request_command_second",
      content: inputFixture([{ type: "text" as const, text: "fork here" }]),
    })
    expectOk(second)
    await waitForThreadIdle(application, sourceId)
    const child = await application.threadManager.forkThread({
      sourceThreadId: sourceId,
      beforeTurnId: second.value.turnId,
    })
    const childId = child.thread.id
    expect(childId).not.toBe(sourceId)
    expectOk(
      await application.handlers.admitInput({
        sessionId: childId,
        requestId: "request_command_child",
        content: inputFixture([{ type: "text" as const, text: "child" }]),
      }),
    )
    await waitForThreadIdle(application, childId)
    expectOk(await application.handlers.deleteSession({ sessionId: sourceId }))
    await application.close()

    const retained = await createYakitoriApplication({
      ...options,
      stream: createFauxProvider([]).stream,
    })
    await expect(
      retained.rolloutAssets.read(commandFiles.reference),
    ).resolves.toEqual(Buffer.from("durable command output"))
    expectOk(await retained.handlers.deleteSession({ sessionId: childId }))
    await retained.close()

    const collected = await createYakitoriApplication({
      ...options,
      stream: createFauxProvider([]).stream,
    })
    try {
      await expect(
        stat(join(collected.sessionStoreRoot, "files", sourceId)),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await collected.close()
    }
  })
})

async function listen(server: HttpServer): Promise<string> {
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const address = server.address()
  if (address === null || typeof address === "string") {
    throw new Error("Expected HTTP server to listen on a TCP address.")
  }
  return `http://${address.address}:${address.port}`
}

async function closeServer(server: HttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
    server.closeAllConnections()
  })
}

async function durableImageFile(
  application: YakitoriApplication,
  threadId: string,
) {
  const stored = await application.threadStore.readThread(threadId)
  const image = stored?.rollout.flatMap((record) => {
    if (
      record.item.type !== "response_item" ||
      record.item.item.item.role !== "user"
    ) {
      return []
    }
    return record.item.item.item.content.filter(
      (block) => block.type === "image",
    )
  })[0]
  if (image === undefined || !("file" in image)) {
    throw new Error("Durable source image was not found.")
  }
  return image.file
}

async function waitForThreadIdle(
  application: YakitoriApplication,
  threadId: string,
): Promise<void> {
  const thread = application.threadManager.getThread(threadId)
  if (thread === undefined || thread.status === "idle") return
  await new Promise<void>((resolve) => {
    const unsubscribe = thread.subscribeStatus((status) => {
      if (status !== "idle") return
      unsubscribe()
      resolve()
    })
  })
}

function expectOk<T>(
  result: ApplicationResult<T>,
): asserts result is Extract<ApplicationResult<T>, { readonly ok: true }> {
  if (!result.ok) {
    throw new Error(
      `Expected success: ${result.error.code}: ${result.error.message}`,
    )
  }
}
