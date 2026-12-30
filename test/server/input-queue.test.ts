import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, onTestFinished } from "vitest"
import { createUserInput } from "../../src/core/user-input.ts"
import {
  InputQueue,
  InputQueueFullError,
  MAX_QUEUED_ITEMS,
} from "../../src/server/input-queue.ts"
import { inputFixture } from "../fixtures/user-input.ts"

describe("separate input queue", () => {
  it("preserves text, editor elements and attachments through edits, reorder and reopen", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-parts-queue-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const path = join(root, "queue.sqlite")
    let queue = new InputQueue(path)
    const image = {
      type: "image" as const,
      name: "queued.png",
      mediaType: "image/png" as const,
      sizeBytes: 42,
      file: { rolloutId: "session_one", path: "image.png" },
    }
    const original = queue.enqueue("session_one", {
      submissionId: "request_mixed",
      content: inputFixture([
        { type: "text", text: "before" },
        image,
        { type: "text", text: "after" },
      ]),
    })
    const next = queue.enqueue("session_one", {
      submissionId: "request_next",
      content: createUserInput("next"),
    })
    expect(queue.enqueue("session_one", original.input)).toEqual(original)
    expect(() =>
      queue.enqueue("session_one", {
        submissionId: original.input.submissionId,
        content: createUserInput("changed"),
      }),
    ).toThrow("conflicts")
    expect(() => queue.reorder("session_one", [original.id])).toThrow(
      "every queued input",
    )
    queue.update("session_one", original.id, {
      submissionId: "request_edited",
      content: inputFixture([image, { type: "text", text: "edited" }]),
    })
    queue.reorder("session_one", [next.id, original.id])
    queue.close()
    queue = new InputQueue(path)
    expect(queue.list("session_one").map((entry) => entry.id)).toEqual([
      next.id,
      original.id,
    ])
    expect(
      queue.getByRequest("session_one", "request_edited")?.input.content,
    ).toEqual(inputFixture([image, { type: "text", text: "edited" }]))
    queue.close()
  })

  it("enforces the configured capacity independently for each thread queue", () => {
    const queue = new InputQueue()
    for (let index = 0; index < MAX_QUEUED_ITEMS; index++) {
      queue.enqueue("session_one", {
        submissionId: `request_${index}`,
        content: inputFixture([
          { type: "text" as const, text: `prompt ${index}` },
        ]),
      })
    }
    expect(() =>
      queue.enqueue("session_one", {
        submissionId: "request_overflow",
        content: inputFixture([{ type: "text" as const, text: "overflow" }]),
      }),
    ).toThrow(InputQueueFullError)
    expect(queue.list("session_one")).toHaveLength(MAX_QUEUED_ITEMS)
    expect(() =>
      queue.enqueue("session_two", {
        submissionId: "request_other",
        content: inputFixture([
          { type: "text" as const, text: "another thread" },
        ]),
      }),
    ).not.toThrow()
    queue.close()
  })
})
