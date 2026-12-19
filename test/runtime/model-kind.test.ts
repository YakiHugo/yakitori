import { expect, it } from "vitest"
import { createConfiguredModelsManager } from "../../src/runtime/models/configured-models-manager.ts"
import { discoveredModelKind } from "../../src/runtime/models/model-kind.ts"

it("does not confuse image input or unknown chat IDs with generation models", () => {
  for (const id of ["gpt-99", "gpt-vision-custom", "my-image-helper"]) {
    expect(
      discoveredModelKind({ id }, "openai", "openai_responses"),
    ).toBeUndefined()
  }
  expect(
    discoveredModelKind({
      id: "custom",
      kind: "chat",
      input_modalities: ["text", "image"],
    }),
  ).toBe("chat")
})

it("keeps audio chat on Chat Completions but excludes it from Responses", () => {
  for (const id of ["gpt-audio-1.5", "gpt-4o-audio-preview"]) {
    expect(
      discoveredModelKind({ id }, "openai", "openai_chat_completions"),
    ).toBeUndefined()
    expect(discoveredModelKind({ id }, "openai", "openai_responses")).toBe(
      "other",
    )
  }
})

it("prevents manual visibility from making native non-chat models executable", async () => {
  const manager = createConfiguredModelsManager({
    provider: "personal",
    serviceId: "openai",
    catalogProvider: "openai",
    wireApi: "openai_responses",
    models: [
      { id: "whisper-1", visible: true, kind: "chat" },
      { id: "gpt-99", visible: false },
      { id: "my-custom-model", visible: true },
    ],
  })
  expect(
    (await manager.listModels({ includeHidden: true })).map(
      (model) => model.model,
    ),
  ).toEqual(["gpt-99", "my-custom-model"])
  expect((await manager.listModels()).map((model) => model.model)).toEqual([
    "my-custom-model",
  ])
  expect(() =>
    manager.resolve({ provider: "personal", model: "whisper-1" }),
  ).toThrow("not a chat model")
  expect(manager.resolve({ provider: "personal", model: "gpt-99" }).model).toBe(
    "gpt-99",
  )
})
