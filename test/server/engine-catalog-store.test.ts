import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import {
  computeFingerprint,
  EngineCatalogStore,
} from "../../src/server/engine-catalog-store.ts"
import {
  type EngineCatalogProbeResult,
  EngineNotReadyError,
} from "../../src/server/engines/engine.ts"
import { AcpRpcError } from "../../src/server/engines/acp/stdio.ts"
import { initializeExternalSessionTables } from "../../src/server/external-session-schema.ts"

function observation(
  agentVersion: string,
  model: string,
): EngineCatalogProbeResult {
  return {
    agentVersion,
    capabilities: {
      load: false,
      resume: false,
      list: false,
      fork: false,
      steer: false,
      queue: false,
      subagents: false,
    },
    controls: [
      {
        id: "model",
        kind: "model",
        label: "Model",
        value: model,
        options: [
          { value: "a", label: "A" },
          { value: "b", label: "B" },
        ],
      },
    ],
    modelOptions: { [model]: [] },
  }
}

it("fences a superseded probe, shares the current probe, and retains catalog data after a refresh failure", async () => {
  using database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const store = new EngineCatalogStore(database, () => {})
  let fingerprint = "old executable"
  const before = Promise.withResolvers<EngineCatalogProbeResult>()
  const after = Promise.withResolvers<EngineCatalogProbeResult>()
  const probe = vi
    .fn()
    .mockReturnValueOnce(before.promise)
    .mockReturnValueOnce(after.promise)
  const refresh = (force = false) =>
    store.refresh("engine", () => fingerprint, probe, force, true)
  const superseded = refresh()
  fingerprint = "replacement executable"
  const current = refresh()
  const alsoCurrent = refresh()
  expect(probe).toHaveBeenCalledTimes(2)
  after.resolve(observation("new", "b"))
  await Promise.all([current, alsoCurrent])
  before.resolve(observation("old", "a"))
  await superseded
  expect(store.get("engine")).toMatchObject({
    status: "ready",
    agentVersion: "new",
    controls: [{ value: "b" }],
  })
  // Live observation from a different version replaces the per-model samples.
  store.observe("engine", fingerprint, observation("newer", "a"))
  expect(store.get("engine")?.modelOptions).toEqual({ a: [] })
  probe.mockRejectedValueOnce(new Error("Engine unavailable"))
  await expect(refresh(true)).rejects.toThrow("Engine unavailable")
  await refresh()
  expect(probe).toHaveBeenCalledTimes(3)
  expect(store.get("engine")).toMatchObject({
    status: "stale",
    agentVersion: "newer",
    controls: [{ value: "a" }],
  })
})

it("shows an explicit sign-in rejection only until a successful session or environment change", async () => {
  using database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const store = new EngineCatalogStore(database, () => {})
  const reject = (error: Error) =>
    store.refresh(
      "engine",
      () => "same",
      async () => {
        throw error
      },
      true,
      false,
    )
  await expect(reject(new Error("unavailable"))).rejects.toThrow("unavailable")
  expect(store.requiresSignIn("engine")).toBe(false)
  await expect(reject(new AcpRpcError(-32000, "login"))).rejects.toThrow(
    "login",
  )
  expect(store.requiresSignIn("engine")).toBe(true)
  store.observe("engine", "same", observation("1.5.0", "a"))
  expect(store.requiresSignIn("engine")).toBe(false)
  store.invalidate("engine", "auth")
  expect(store.get("engine")?.status).toBe("stale")
  expect(store.requiresSignIn("engine")).toBe(true)
  store.checkFingerprint("engine", "new credentials")
  expect(store.requiresSignIn("engine")).toBe(false)
})

it("keeps a newer live observation when a probe completes with the same fingerprint", async () => {
  using database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const store = new EngineCatalogStore(database, () => {})
  const probe = Promise.withResolvers<EngineCatalogProbeResult>()
  const refresh = store.refresh(
    "engine",
    () => "same",
    () => probe.promise,
    true,
    true,
  )
  store.observe("engine", "same", observation("1.5.0", "b"))
  probe.resolve(observation("1.5.0", "a"))
  await refresh
  expect(store.get("engine")?.controls[0]?.value).toBe("b")
})

it("clears cached model settings when the engine reports an explicit empty config", () => {
  using database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const store = new EngineCatalogStore(database, () => {})
  const initial = observation("1.5.0", "a")
  store.observe("engine", "same", initial)
  store.observe("engine", "same", {
    ...initial,
    controls: [],
    modelOptions: {},
  })
  expect(store.get("engine")).toMatchObject({ controls: [], modelOptions: {} })
})

it("retains cached models when controls are omitted and allows retry after EngineNotReadyError", async () => {
  using database = new DatabaseSync(":memory:")
  initializeExternalSessionTables(database)
  const store = new EngineCatalogStore(database, () => {})
  const probe = vi
    .fn<() => Promise<EngineCatalogProbeResult>>()
    .mockRejectedValueOnce(new EngineNotReadyError("initializing"))
    .mockResolvedValueOnce(observation("1.5.0", "a"))
  await expect(
    store.refresh("engine", () => "same", probe, false, true),
  ).rejects.toThrow("initializing")
  await store.refresh("engine", () => "same", probe, false, true)
  expect(probe).toHaveBeenCalledTimes(2)
  expect(store.get("engine")).toMatchObject({
    status: "ready",
    controls: [{ id: "model", value: "a" }],
  })
  store.observe("engine", "same", {
    capabilities: observation("1.5.0", "a").capabilities,
    modelOptions: {},
  })
  expect(store.get("engine")).toMatchObject({
    status: "ready",
    controls: [{ id: "model", value: "a" }],
    modelOptions: { a: [] },
  })
})

it("fingerprints the PATH executable and credentials under the engine's HOME", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-catalog-fingerprint-"))
  try {
    const bin = join(root, "bin")
    const oauth = join(root, ".gemini")
    await Promise.all([mkdir(bin), mkdir(oauth)])
    const binary = join(bin, "agy")
    const credentials = join(oauth, "oauth_creds.json")
    const fingerprint = () =>
      computeFingerprint(
        "agy",
        {
          label: "Antigravity",
          command: "agy",
          args: ["acp"],
        },
        root,
        { PATH: bin, HOME: root },
      )
    const missing = fingerprint()
    await writeFile(binary, "binary sample", { mode: 0o700 })
    const installed = fingerprint()
    expect(installed).not.toBe(missing)
    await writeFile(credentials, "{}")
    const signedIn = fingerprint()
    expect(signedIn).not.toBe(installed)
    await writeFile(credentials, '{ "fixture": true }')
    expect(fingerprint()).not.toBe(signedIn)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
