import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createFileModelsCacheStore } from "../../src/runtime/models/models-cache-store.ts"
import {
  captureModelsManager,
  createDiscoveringModelsManager,
  type DiscoveredModel,
  type PersistedModelsCache,
} from "../../src/runtime/models/models-manager.ts"

describe("discovering models manager", () => {
  it.each([
    { efforts: [], expectedDefault: undefined },
    { efforts: ["low"], expectedDefault: undefined },
    { efforts: ["low", "medium"], expectedDefault: "medium" },
  ])("uses the same effective efforts $efforts in the directory and execution", async ({
    efforts,
    expectedDefault,
  }) => {
    const manager = createDiscoveringModelsManager({
      provider: "work",
      catalogProvider: "openai",
      identity: async () => "account",
      discover: async () => [{ id: "gpt-6-sol", efforts }],
    })
    const [listed] = await manager.listModels()
    const resolved = manager.resolve({ provider: "work", model: "gpt-6-sol" })
    expect(listed?.efforts).toEqual(efforts)
    expect(listed?.effortStyle).toBe(efforts.length === 0 ? "none" : "levels")
    expect(listed?.defaultEffort).toBe(expectedDefault)
    expect(resolved.efforts).toEqual(efforts)
    expect(resolved.defaultEffort).toBe(expectedDefault)
  })

  it("publishes discovered image details, speeds and capacities consistently", async () => {
    const manager = createDiscoveringModelsManager({
      provider: "work",
      catalogProvider: "openai",
      identity: async () => "account",
      discover: async () => [
        {
          id: "gpt-6-sol",
          imageDetailModes: ["high"],
          speeds: ["standard"],
          contextWindowTokens: 64_000,
          contextWindowScope: "input",
          maxOutputTokens: 4_000,
        },
      ],
    })
    const [listed] = await manager.listModels()
    const selection = { provider: "work", model: "gpt-6-sol" }
    expect(listed).toMatchObject({
      imageDetailModes: ["high"],
      speeds: ["standard"],
      contextWindowTokens: 64_000,
      maxOutputTokens: 4_000,
    })
    expect(manager.resolve(selection).imageDetailModes).toEqual(["high"])
    expect(manager.capacity(selection)).toEqual({
      contextWindowTokens: 64_000,
      maxContextWindowTokens: 64_000,
      effectiveContextWindowPercent: 100,
      contextWindowScope: "input",
    })
    expect(() => manager.validate({ ...selection, speed: "fast" })).toThrow(
      "not supported",
    )
  })

  it("captures the first refreshed catalog and preserves it while later refreshes publish", async () => {
    let upstream: readonly DiscoveredModel[] = [
      {
        id: "coder",
        contextWindowTokens: 64_000,
        imageDetailModes: ["high"],
        efforts: ["low"],
        defaultEffort: "low",
      },
    ]
    const manager = createDiscoveringModelsManager({
      provider: "work",
      identity: async () => "account",
      discover: async () => upstream,
    })
    const active = captureModelsManager(manager)
    await active.refresh()
    upstream = [
      {
        id: "coder",
        contextWindowTokens: 128_000,
        imageDetailModes: ["original"],
        efforts: ["high"],
        defaultEffort: "high",
      },
    ]
    await manager.refresh({ force: true })
    await active.refresh({ force: true })
    const selection = { provider: "work", model: "coder" }
    expect(active.capacity(selection)?.contextWindowTokens).toBe(64_000)
    expect(active.resolve(selection)).toMatchObject({
      imageDetailModes: ["high"],
      defaultEffort: "low",
    })
    expect((await active.listModels())[0]).toMatchObject({
      contextWindowTokens: 64_000,
      imageDetailModes: ["high"],
      defaultEffort: "low",
    })
    expect(() => active.validate({ ...selection, effort: "high" })).toThrow(
      "not supported",
    )
    expect(manager.capacity(selection)?.contextWindowTokens).toBe(128_000)
    expect(manager.resolve(selection)).toMatchObject({
      imageDetailModes: ["original"],
      defaultEffort: "high",
    })
  })

  it("does not reuse or publish account catalogs when credential identity is unknown", async () => {
    const save = vi.fn()
    const manager = createDiscoveringModelsManager({
      provider: "work",
      identity: async () => undefined,
      discover: async () => [{ id: "unowned" }],
      cacheStore: {
        load: async () => ({
          identity: undefined,
          fetchedAt: Date.now(),
          models: [{ id: "persisted-unowned" }],
        }),
        save,
      },
    })
    expect(await manager.listModels()).toEqual([])
    expect(save).not.toHaveBeenCalled()
    expect(
      manager.resolve({ provider: "work", model: "unowned" })
        .usedFallbackModelMetadata,
    ).toBe(true)
  })

  it("blocks only a cold cache on the first fetch", async () => {
    const gate = deferred<readonly DiscoveredModel[]>()
    let discovered = false
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover: () => {
        discovered = true
        return gate.promise
      },
    })

    let returned = false
    const pending = manager.refresh().then(() => {
      returned = true
    })
    await vi.waitFor(() => expect(discovered).toBe(true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(returned).toBe(false)

    gate.resolve([{ id: "gpt-cold", contextWindowTokens: 100_000 }])
    await pending
    expect(
      manager.capacity({ provider: "codex", model: "gpt-cold" }),
    ).toMatchObject({ contextWindowTokens: 100_000 })
  })

  it("revalidates an expired cache in the background without blocking refresh", async () => {
    let now = 0
    const revalidation = deferred<readonly DiscoveredModel[]>()
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockResolvedValueOnce([
        { id: "gpt-5.6-sol", contextWindowTokens: 100_000 },
      ])
      .mockImplementationOnce(() => revalidation.promise)
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover,
      now: () => now,
      ttlMs: 100,
    })

    await manager.refresh()
    expect(discover).toHaveBeenCalledTimes(1)

    now = 101
    // refresh() returns without waiting for the in-flight revalidation.
    await manager.refresh()
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2))
    // The revalidation is still in flight; the expired entry keeps serving.
    expect(
      manager.capacity({ provider: "codex", model: "gpt-5.6-sol" }),
    ).toMatchObject({ contextWindowTokens: 100_000 })

    revalidation.resolve([{ id: "gpt-5.6-sol", contextWindowTokens: 200_000 }])
    await vi.waitFor(() =>
      expect(
        manager.capacity({ provider: "codex", model: "gpt-5.6-sol" }),
      ).toMatchObject({ contextWindowTokens: 200_000 }),
    )
  })

  it("serves the cached catalog while a version change queues behind revalidation", async () => {
    const older = deferred<readonly DiscoveredModel[]>()
    let version = "1.0.0"
    let now = 0
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockResolvedValueOnce([{ id: "cached" }])
      .mockReturnValueOnce(older.promise)
      .mockResolvedValueOnce([{ id: "new" }])
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      clientVersion: () => version,
      discover,
      now: () => now,
      ttlMs: 100,
    })
    await manager.refresh()
    now = 101
    await manager.refresh()
    version = "2.0.0"
    const models = async () =>
      (await manager.listModels()).map((model) => model.model)
    expect(await models()).toEqual(["cached"])
    const forced = manager.refresh({ force: true })
    older.resolve([{ id: "old" }])
    await forced
    expect(await models()).toEqual(["new"])
    expect(discover).toHaveBeenCalledTimes(3)
    expect(discover).toHaveBeenLastCalledWith("2.0.0")
  })

  it("scopes the cached catalog to the account that produced it", async () => {
    let identity = "account_a"
    const revalidation = deferred<readonly DiscoveredModel[]>()
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockResolvedValueOnce([
        { id: "gpt-account-model", contextWindowTokens: 111_000 },
      ])
      .mockImplementationOnce(() => revalidation.promise)
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => identity,
      discover,
    })

    await manager.refresh()
    expect(
      manager.capacity({ provider: "codex", model: "gpt-account-model" }),
    ).toMatchObject({ contextWindowTokens: 111_000 })

    identity = "account_b"
    const pending = manager.refresh()
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2))
    // The old account's entry was evicted before the new fetch landed.
    expect(
      manager.capacity({ provider: "codex", model: "gpt-account-model" }),
    ).toBeUndefined()

    revalidation.resolve([{ id: "gpt-b-model", contextWindowTokens: 222_000 }])
    await pending
    expect(
      manager.capacity({ provider: "codex", model: "gpt-account-model" }),
    ).toBeUndefined()
    expect(
      manager.capacity({ provider: "codex", model: "gpt-b-model" }),
    ).toMatchObject({ contextWindowTokens: 222_000 })
  })

  it("discards a fetch whose account changed while it was in flight", async () => {
    let identity = "account_a"
    const gate = deferred<readonly DiscoveredModel[]>()
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValue([{ id: "gpt-b-model", contextWindowTokens: 222_000 }])
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => identity,
      discover,
    })

    const pending = manager.refresh()
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1))
    identity = "account_b"
    gate.resolve([{ id: "gpt-a-only-model", contextWindowTokens: 111_000 }])
    await pending

    // The late result belongs to the old account and was not installed.
    expect(
      manager.capacity({ provider: "codex", model: "gpt-a-only-model" }),
    ).toBeUndefined()

    await manager.refresh()
    expect(discover).toHaveBeenCalledTimes(2)
    expect(
      manager.capacity({ provider: "codex", model: "gpt-b-model" }),
    ).toMatchObject({ contextWindowTokens: 222_000 })
  })

  it("fetches a new account while the previous account's discovery is still in flight", async () => {
    let identity = "account_a"
    const first = deferred<readonly DiscoveredModel[]>()
    const second = deferred<readonly DiscoveredModel[]>()
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => identity,
      discover,
    })

    const oldRefresh = manager.refresh()
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1))
    identity = "account_b"
    const newRefresh = manager.refresh()
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2))

    second.resolve([{ id: "gpt-b-model", contextWindowTokens: 222_000 }])
    await newRefresh
    expect(
      manager.capacity({ provider: "codex", model: "gpt-b-model" }),
    ).toMatchObject({ contextWindowTokens: 222_000 })
    first.resolve([{ id: "gpt-a-model", contextWindowTokens: 111_000 }])
    await oldRefresh
    expect(
      manager.capacity({ provider: "codex", model: "gpt-b-model" }),
    ).toMatchObject({ contextWindowTokens: 222_000 })
    expect(
      manager.capacity({ provider: "codex", model: "gpt-a-model" }),
    ).toBeUndefined()
  })

  it("persists the newer account after an older account's slow cache write", async () => {
    let identity = "account_a"
    let persistedIdentity: string | undefined
    const firstSave = deferred<void>()
    const save = vi.fn(async (entry: PersistedModelsCache) => {
      if (entry.identity === "account_a") await firstSave.promise
      persistedIdentity = entry.identity
    })
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => identity,
      discover: async () => [
        { id: `model-${identity}`, instructions: identity },
      ],
      cacheStore: { load: async () => undefined, save },
    })

    const oldRefresh = manager.refresh()
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
    identity = "account_b"
    const newRefresh = manager.refresh()
    await vi.waitFor(() =>
      expect(
        manager.resolve({ provider: "codex", model: "model-account_b" })
          .instructions,
      ).toBe("account_b"),
    )
    expect(save).toHaveBeenCalledTimes(1)

    firstSave.resolve(undefined)
    await Promise.all([oldRefresh, newRefresh])
    expect(persistedIdentity).toBe("account_b")
    expect(save).toHaveBeenCalledTimes(2)
  })

  it("retries discovery after a failure instead of suppressing retries", async () => {
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([
        { id: "gpt-retry-test", contextWindowTokens: 100_000 },
      ])
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover,
      ttlMs: 60_000,
    })

    await manager.refresh()
    expect(discover).toHaveBeenCalledTimes(1)
    expect(
      manager.resolve({ provider: "codex", model: "gpt-retry-test" }),
    ).toMatchObject({ usedFallbackModelMetadata: true })

    await manager.refresh()
    expect(discover).toHaveBeenCalledTimes(2)
    expect(
      manager.capacity({ provider: "codex", model: "gpt-retry-test" }),
    ).toMatchObject({ contextWindowTokens: 100_000 })
  })
})

describe("persisted models cache", () => {
  let root: string | undefined
  afterEach(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true })
    root = undefined
  })

  it("shares an in-flight disk load across concurrent first refreshes", async () => {
    const disk = deferred<{
      identity: string
      fetchedAt: number
      models: readonly DiscoveredModel[]
    }>()
    const load = vi.fn(() => disk.promise)
    const discover = vi.fn<() => Promise<readonly DiscoveredModel[]>>()
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover,
      cacheStore: { load, save: async () => {} },
    })

    const first = manager.refresh()
    const second = manager.refresh()
    expect(load).toHaveBeenCalledTimes(1)
    disk.resolve({
      identity: "account",
      fetchedAt: Date.now(),
      models: [{ id: "gpt-disk", contextWindowTokens: 321_000 }],
    })
    await Promise.all([first, second])
    expect(discover).not.toHaveBeenCalled()
    expect(
      manager.capacity({ provider: "codex", model: "gpt-disk" }),
    ).toMatchObject({
      contextWindowTokens: 321_000,
    })
  })

  it("starts a cold process with the last good catalog", async () => {
    root = await mkdtemp(join(tmpdir(), "yakitori-models-cache-"))
    const store = createFileModelsCacheStore({
      provider: "codex",
      directory: root,
    })
    const first = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover: async () => [
        {
          id: "gpt-persisted",
          contextWindowTokens: 321_000,
          toolOutputTruncation: { mode: "bytes", limit: 8_000 },
          capabilities: {
            inputModalities: ["text", "image"],
            imageDetailModes: ["high"],
            shellToolType: "unified_exec",
            applyPatchToolType: "custom",
            fileEditingToolType: "none",
            supportsNativeToolSearch: true,
            supportsCustomTools: true,
          },
        },
      ],
      cacheStore: store,
    })
    await first.refresh()

    // A new manager over the same store serves the persisted catalog without
    // touching the network.
    const discover = vi.fn<() => Promise<readonly DiscoveredModel[]>>()
    const second = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover,
      cacheStore: store,
    })
    await second.refresh()
    expect(
      second.capacity({ provider: "codex", model: "gpt-persisted" }),
    ).toMatchObject({ contextWindowTokens: 321_000 })
    expect(
      second.resolve({ provider: "codex", model: "gpt-persisted" }),
    ).toMatchObject({
      toolOutputTruncation: { mode: "bytes", limit: 8_000 },
      inputModalities: ["text", "image"],
      applyPatchToolType: "custom",
      usedFallbackModelMetadata: false,
    })
    expect(discover).not.toHaveBeenCalled()
  })

  it("ignores a persisted catalog from another account", async () => {
    root = await mkdtemp(join(tmpdir(), "yakitori-models-cache-"))
    const store = createFileModelsCacheStore({
      provider: "codex",
      directory: root,
    })
    await store.save({
      identity: "account_a",
      fetchedAt: Date.now(),
      models: [{ id: "gpt-persisted", contextWindowTokens: 321_000 }],
    })

    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockResolvedValue([{ id: "gpt-b-model", contextWindowTokens: 222_000 }])
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account_b",
      discover,
      cacheStore: store,
    })
    await manager.refresh()

    expect(
      manager.capacity({ provider: "codex", model: "gpt-persisted" }),
    ).toBeUndefined()
    expect(discover).toHaveBeenCalledTimes(1)
    expect(
      manager.capacity({ provider: "codex", model: "gpt-b-model" }),
    ).toMatchObject({ contextWindowTokens: 222_000 })
  })

  it("serves an expired persisted catalog while revalidating", async () => {
    root = await mkdtemp(join(tmpdir(), "yakitori-models-cache-"))
    const store = createFileModelsCacheStore({
      provider: "codex",
      directory: root,
    })
    await store.save({
      identity: "account",
      fetchedAt: 1_000,
      models: [{ id: "gpt-persisted", contextWindowTokens: 321_000 }],
    })

    const revalidation = deferred<readonly DiscoveredModel[]>()
    const discover = vi
      .fn<() => Promise<readonly DiscoveredModel[]>>()
      .mockImplementation(() => revalidation.promise)
    const manager = createDiscoveringModelsManager({
      provider: "codex",
      identity: async () => "account",
      discover,
      cacheStore: store,
      now: () => 1_000 + 5 * 60 * 1_000,
      ttlMs: 5 * 60 * 1_000,
    })
    await manager.refresh()
    expect(
      manager.capacity({ provider: "codex", model: "gpt-persisted" })
        ?.contextWindowTokens,
    ).toBe(321_000)
    revalidation.resolve([])
    await vi.waitFor(() =>
      expect(
        manager.capacity({ provider: "codex", model: "gpt-persisted" }),
      ).toBeUndefined(),
    )
    expect(discover).toHaveBeenCalledTimes(1)
  })

  it("keeps concurrent stores' saves atomic and independently successful", async () => {
    root = await mkdtemp(join(tmpdir(), "yakitori-models-cache-"))
    const directory = root
    const entries = Array.from({ length: 8 }, (_, index) => ({
      identity: `account_${index}`,
      fetchedAt: index,
      models: [
        {
          id: `model_${index}`,
          instructions: "x".repeat(16_384 * (index + 1)),
        },
      ],
    }))
    const results = await Promise.allSettled(
      entries.map((entry) =>
        createFileModelsCacheStore({ provider: "codex", directory }).save(
          entry,
        ),
      ),
    )
    expect(results.every((result) => result.status === "fulfilled")).toBe(true)
    const persisted = await createFileModelsCacheStore({
      provider: "codex",
      directory: root,
    }).load()
    expect(entries).toContainEqual(persisted)
  })

  it.each([
    { efforts: null },
    { efforts: [42] },
    { instructions: {} },
    { contextWindowTokens: -1 },
    { effectiveContextWindowPercent: "100" },
    { inputModalities: ["invalid"] },
    { capabilities: { inputModalities: null } },
    {
      capabilities: {
        inputModalities: ["text"],
        imageDetailModes: [],
        shellToolType: "unified_exec",
        fileEditingToolType: ["none"],
        supportsNativeToolSearch: false,
        supportsCustomTools: false,
      },
    },
    { toolOutputTruncation: { mode: "bytes", limit: -1 } },
  ])("treats invalid discovered model fields as a cold cache: %j", async (fields) => {
    root = await mkdtemp(join(tmpdir(), "yakitori-models-cache-"))
    await writeFile(
      join(root, "codex.json"),
      JSON.stringify({
        identity: "account",
        fetchedAt: Date.now(),
        models: [{ id: "gpt-persisted", ...fields }],
      }),
    )
    const store = createFileModelsCacheStore({
      provider: "codex",
      directory: root,
    })
    await expect(store.load()).resolves.toBeUndefined()
  })

  it("treats a malformed cache file as absent", async () => {
    root = await mkdtemp(join(tmpdir(), "yakitori-models-cache-"))
    await writeFile(join(root, "codex.json"), "not json")
    const store = createFileModelsCacheStore({
      provider: "codex",
      directory: root,
    })
    await expect(store.load()).resolves.toBeUndefined()
  })
})

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

it("revalidates a persisted catalog when the discovery protocol version changes", async () => {
  const writes: unknown[] = []
  const manager = createDiscoveringModelsManager({
    provider: "codex",
    identity: async () => "account",
    catalogVersion: "new-protocol",
    discover: async () => [{ id: "new-coder" }],
    cacheStore: {
      load: async () => ({
        identity: "account",
        fetchedAt: Date.now(),
        catalogVersion: "old-protocol",
        models: [{ id: "old-coder" }],
      }),
      save: async (entry) => {
        writes.push(entry)
      },
    },
  })
  expect((await manager.listModels()).map((m) => m.model)).toEqual([
    "new-coder",
  ])
  expect(writes).toEqual([
    expect.objectContaining({
      catalogVersion: "new-protocol",
      models: [{ id: "new-coder" }],
    }),
  ])
})
