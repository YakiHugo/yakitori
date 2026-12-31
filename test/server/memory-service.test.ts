import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { parseMemoryEntryFile } from "../../src/core/memory-files.ts"
import type {
  MemoryEntryMutationResponse,
  MemoryForgetResponse,
  MemoryRpcResponses,
  MemoryListResponse,
  MemorySessionModeResponse,
  MemorySyncResponse,
} from "../../src/protocol/rpc-memory.ts"
import { memoryChangedMethod } from "../../src/protocol/rpc-wire.ts"
import { createMemoryTools } from "../../src/runtime/tools/memory.ts"
import { portableMemories } from "../../src/shared/memory-transfer.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import { ConfigurationError } from "../../src/server/config-errors.ts"
import { ApiErrorCode } from "../../src/server/protocol.ts"
import { INVALID_PARAMS } from "../../src/server/rpc/messages.ts"
import type { MessageProcessor } from "../../src/server/rpc/message-processor.ts"
import { createUserConfigStore } from "../../src/server/user-config.ts"

const tempDirs: string[] = []
const closeables: Array<() => Promise<void> | void> = []

async function makeTempDir(prefix = "yakitori-memory-svc-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const close of closeables.splice(0).reverse()) {
    await close()
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

type RpcErrorPayload = Readonly<{
  code: number
  message: string
  data?: unknown
}>

type RpcNotification = Readonly<{
  method: string
  params: unknown
}>

function createRpcClient(processor: MessageProcessor) {
  const handle = processor.openConnection()
  let nextId = 1
  const pending = new Map<
    number,
    Readonly<{
      resolve: (value: unknown) => void
      reject: (error: RpcErrorPayload) => void
    }>
  >()
  const notifications: RpcNotification[] = []

  handle.onMessage((text) => {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (typeof parsed.id === "number") {
      const waiter = pending.get(parsed.id)
      if (!waiter) return
      pending.delete(parsed.id)
      if ("error" in parsed && parsed.error !== undefined) {
        waiter.reject(parsed.error as RpcErrorPayload)
      } else {
        waiter.resolve(parsed.result)
      }
      return
    }
    if (typeof parsed.method === "string") {
      notifications.push({
        method: parsed.method,
        params: parsed.params,
      })
    }
  })

  const call = <T>(method: string, params: unknown = {}): Promise<T> => {
    const id = nextId++
    return new Promise<T>((resolve, reject) => {
      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      })
      handle.send(JSON.stringify({ id, method, params }))
    })
  }

  return {
    notifications,
    async initialize() {
      await call("initialize", {
        clientInfo: { name: "memory-test", version: "1.0.0" },
      })
    },
    call,
    async close() {
      await processor.closeConnection(handle.id)
    },
  }
}

describe("user-only [memory] configuration", () => {
  it("parses [memory] from user config and rejects project .yakitori/config.toml overrides", async () => {
    const root = await makeTempDir("yakitori-memory-cfg-")
    const configPath = join(root, "user-config.toml")
    const workspace = join(root, "workspace")
    await mkdir(join(workspace, ".yakitori"), { recursive: true })

    const store = createUserConfigStore({
      configPath,
      workspaceRoot: workspace,
    })

    // Unset defaults to undefined (MemoryService interprets !== false as enabled).
    expect((await store.readConfiguration()).memory).toBeUndefined()

    // User-level [memory] config parses cleanly.
    await writeFile(
      configPath,
      `[memory]\nenabled = false\n\n[projects."${workspace}"]\ntrust_level = "trusted"\n`,
    )
    expect((await store.readConfiguration()).memory).toEqual({ enabled: false })

    // Invalid field or non-boolean enabled rejected.
    await writeFile(configPath, "[memory]\nunknown = true\n")
    await expect(store.readConfiguration()).rejects.toBeInstanceOf(
      ConfigurationError,
    )
    await writeFile(configPath, '[memory]\nenabled = "yes"\n')
    await expect(store.readConfiguration()).rejects.toBeInstanceOf(
      ConfigurationError,
    )

    // Restore valid user config with trusted project, then put [memory] in project config.
    await writeFile(
      configPath,
      `[memory]\nenabled = true\n\n[projects."${workspace}"]\ntrust_level = "trusted"\n`,
    )
    await writeFile(
      join(workspace, ".yakitori", "config.toml"),
      "[memory]\nenabled = false\n",
    )

    await expect(
      store.readConfiguration({ cwd: workspace }),
    ).rejects.toMatchObject({
      name: "ConfigurationError",
      message: "Memory must be configured in the user configuration.",
      keyPath: "memory",
    })
  })
})

describe("MemoryService RPC & runtime port", () => {
  it("rechecks the selected Codex source and local revision before crossing the file boundary", async () => {
    const rootDir = await makeTempDir()
    const home = join(rootDir, "codex")
    const root = join(home, "memories_v2")
    await mkdir(join(root, "extensions", "ad_hoc"), { recursive: true })
    vi.stubEnv("CODEX_HOME", home)
    closeables.push(() => {
      vi.unstubAllEnvs()
    })
    const app = await createYakitoriApplication({
      rootDir,
      workspace: rootDir,
      provider: "faux",
      mcp: false,
      skills: false,
    })
    closeables.push(() => app.close())
    const { processor, dispose } = app.createMessageProcessor()
    closeables.push(dispose)
    const rpc = createRpcClient(processor)
    closeables.push(() => rpc.close())
    await rpc.initialize()
    const params = {
      platform: "codex",
      scope: "global",
      layout: "memories_v2",
      file: "memory_summary.md",
    }
    const summary = join(root, params.file)
    await writeFile(summary, "- Use pnpm")
    const preview = () =>
      rpc.call<MemoryRpcResponses["memory/import/preview"]>(
        "memory/import/preview",
        params,
      )
    const stale = await preview()
    await writeFile(summary, "- Prefer npm")
    await expect(
      rpc.call("memory/import/commit", {
        ...params,
        selected: [stale.items[0]?.key],
      }),
    ).rejects.toMatchObject({ code: -32009 })
    await rpc.call("memory/import/commit", {
      ...params,
      selected: [(await preview()).items[0]?.key],
    })
    const { entries } = await rpc.call<MemoryListResponse>("memory/list")
    const entry = entries[0]
    if (!entry) throw new Error("No imported entry")
    expect(entry.importSource?.platform).toBe("codex")
    const { directories } =
      await rpc.call<MemoryRpcResponses["memory/codex/list"]>(
        "memory/codex/list",
      )
    const request = {
      layout: params.layout,
      root: directories[0]?.root,
      scope: params.scope,
      selected: [{ id: entry.id, revision: entry.revision }],
    }
    await expect(
      rpc.call("memory/codex/export", { ...request, root: home }),
    ).rejects.toMatchObject({ code: -32009 })
    const { path } = await rpc.call<{ path: string }>(
      "memory/codex/export",
      request,
    )
    expect(await readFile(path, "utf8")).toContain("Prefer npm")
    await rpc.call("memory/update", { id: entry.id, body: "Changed" })
    await expect(
      rpc.call("memory/codex/export", request),
    ).rejects.toMatchObject({ code: -32009 })
    expect(await readFile(summary, "utf8")).toBe("- Prefer npm")
  })

  it("binds imports to reviewed content and scope and preserves edits and forget decisions", async () => {
    const rootDir = await makeTempDir()
    const workspace = join(rootDir, "workspace")
    await mkdir(workspace)
    const app = await createYakitoriApplication({
      rootDir,
      workspace,
      provider: "faux",
      mcp: false,
      skills: false,
      memory: { isEphemeralPath: () => false },
    })
    closeables.push(() => app.close())
    const { processor, dispose } = app.createMessageProcessor()
    closeables.push(dispose)
    const rpc = createRpcClient(processor)
    closeables.push(() => rpc.close())
    await rpc.initialize()
    const params = {
      platform: "chatgpt",
      scope: "global",
      cwd: workspace,
      text: "## Notes\n- Language — Prefer Chinese\n- language — Prefer   Chinese\n- API_KEY=private\n- /Users/example/work\n- Prefer examples",
    }
    const preview = (input: unknown) =>
      rpc.call<MemoryRpcResponses["memory/import/preview"]>(
        "memory/import/preview",
        input,
      )
    const { items } = await preview(params)
    expect(items.map((item) => item.state)).toEqual([
      "ready",
      "duplicate",
      "sensitive",
      "sensitive",
      "ready",
    ])
    expect(JSON.stringify(items)).not.toContain("private")
    const selected = [items[0]?.key]
    for (const changes of [
      { scope: "project" },
      { text: "- Other" },
      { selected: [items[2]?.key] },
    ]) {
      await expect(
        rpc.call("memory/import/commit", { ...params, selected, ...changes }),
      ).rejects.toMatchObject({ code: -32009 })
    }
    const commit = { ...params, selected }
    await rpc.call("memory/import/commit", commit)
    await expect(
      rpc.call("memory/import/commit", commit),
    ).rejects.toMatchObject({ code: -32009 })
    const list = await rpc.call<MemoryListResponse>("memory/list", {
      cwd: workspace,
    })
    expect(list.entries).toMatchObject([
      {
        title: "Language",
        body: "Prefer Chinese",
        origin: "imported",
        importSource: { platform: "chatgpt" },
      },
    ])
    const bundle = {
      ...params,
      platform: "yakitori",
      text: portableMemories(list.entries),
    }
    expect((await preview(bundle)).items[0]?.state).toBe("duplicate")
    const id = list.entries[0]?.id
    await rpc.call("memory/update", { id, body: "Updated" })
    expect((await preview(params)).items[0]?.state).toBe("duplicate")
    await rpc.call("memory/forget", { id })
    expect((await preview(bundle)).items[0]?.state).toBe("forgotten")
    expect((await preview(params)).items[0]?.state).toBe("forgotten")
  })

  it("supports full RPC lifecycle: create, list, update, conflict, sync, archive, restore, and forget", async () => {
    const rootDir = await makeTempDir("yakitori-memory-app-")
    const workspace = join(rootDir, "workspace")
    await mkdir(workspace, { recursive: true })

    const app = await createYakitoriApplication({
      rootDir,
      workspace,
      provider: "faux",
      mcp: false,
      skills: false,
      memory: {
        // Temp dirs live under /tmp; mark this test workspace non-ephemeral.
        isEphemeralPath: () => false,
      },
    })
    closeables.push(() => app.close())

    const { processor, dispose } = app.createMessageProcessor()
    closeables.push(dispose)
    const rpc = createRpcClient(processor)
    closeables.push(() => rpc.close())
    await rpc.initialize()

    // Initial list: enabled defaults to true, non-ephemeral project directory resolved.
    const initial = await rpc.call<MemoryListResponse>("memory/list", {
      cwd: workspace,
    })
    expect(initial.enabled).toBe(true)
    expect(initial.entries).toEqual([])
    expect(initial.directory.projectKey).toBeTruthy()
    expect(initial.directory.ephemeralWorkspace).toBeUndefined()

    // Create global and project entries.
    const createdGlobal = await rpc.call<MemoryEntryMutationResponse>(
      "memory/create",
      {
        scope: "global",
        kind: "preference",
        title: "Package manager",
        body: "Always use pnpm in this environment.",
        pinned: true,
        cwd: workspace,
      },
    )
    expect(createdGlobal.entry.scope).toBe("global")
    expect(createdGlobal.entry.revision).toBe(1)
    expect(createdGlobal.entry.pinned).toBe(true)

    const createdProject = await rpc.call<MemoryEntryMutationResponse>(
      "memory/create",
      {
        scope: "project",
        kind: "project",
        title: "Test suite command",
        body: "Run pnpm test for verification.",
        cwd: workspace,
      },
    )
    expect(createdProject.entry.scope).toBe("project")
    expect(createdProject.entry.projectKey).toBe(initial.directory.projectKey)
    expect(createdProject.stats.globalCount).toBe(1)
    expect(createdProject.stats.projectCount).toBe(1)

    // memory/changed notifications were emitted.
    expect(
      rpc.notifications.filter((n) => n.method === memoryChangedMethod).length,
    ).toBeGreaterThanOrEqual(2)

    // List and query.
    const listed = await rpc.call<MemoryListResponse>("memory/list", {
      scope: "all",
      status: "active",
      cwd: workspace,
      query: "pnpm",
    })
    expect(listed.entries.map((entry) => entry.id)).toEqual([
      createdGlobal.entry.id,
      createdProject.entry.id,
    ])

    // Update entry succeeds and increments revision.
    const updated = await rpc.call<MemoryEntryMutationResponse>(
      "memory/update",
      {
        id: createdProject.entry.id,
        expectedRevision: 1,
        body: "Run pnpm test and pnpm typecheck.",
        cwd: workspace,
      },
    )
    expect(updated.entry.revision).toBe(2)
    expect(updated.entry.body).toBe("Run pnpm test and pnpm typecheck.")

    // Stale expectedRevision fails with Conflict.
    await expect(
      rpc.call("memory/update", {
        id: createdProject.entry.id,
        expectedRevision: 1,
        body: "Stale write",
        cwd: workspace,
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: ApiErrorCode.Conflict,
        expected: 1,
        actual: 2,
      }),
    })

    // Bad params return INVALID_PARAMS.
    await expect(
      rpc.call("memory/create", {
        scope: "invalid",
        kind: "preference",
        title: "Bad",
        body: "Bad",
      }),
    ).rejects.toMatchObject({
      code: INVALID_PARAMS,
    })

    // Manual disk edit followed by memory/sync detects user edit.
    const entryDiskPath = join(
      initial.directory.memoryRoot,
      updated.entry.relativePath,
    )
    expect(existsSync(entryDiskPath)).toBe(true)
    const rawDisk = await readFile(entryDiskPath, "utf8")
    const parsedBeforeEdit = parseMemoryEntryFile(rawDisk)
    expect(parsedBeforeEdit.title).toBe("Test suite command")
    const handEdited = rawDisk.replace(
      "Run pnpm test and pnpm typecheck.",
      "Run pnpm test, pnpm typecheck, and pnpm lint.",
    )
    await writeFile(entryDiskPath, handEdited, "utf8")

    const synced = await rpc.call<MemorySyncResponse>("memory/sync", {
      cwd: workspace,
    })
    expect(synced.synced).toBe(1)
    expect(synced.userModifiedDetected).toBe(1)

    const afterSync = await rpc.call<MemoryListResponse>("memory/list", {
      scope: "project",
      cwd: workspace,
    })
    expect(afterSync.entries[0]?.userModified).toBe(true)
    expect(afterSync.entries[0]?.body).toBe(
      "Run pnpm test, pnpm typecheck, and pnpm lint.",
    )
    const syncedRevision = afterSync.entries[0]?.revision ?? 0
    expect(syncedRevision).toBe(3)

    // Archive and restore.
    const archived = await rpc.call<MemoryEntryMutationResponse>(
      "memory/archive",
      {
        id: createdProject.entry.id,
        expectedRevision: syncedRevision,
        cwd: workspace,
      },
    )
    expect(archived.entry.status).toBe("archived")
    expect(archived.stats.archivedCount).toBe(1)
    expect(archived.stats.projectCount).toBe(0)

    const restored = await rpc.call<MemoryEntryMutationResponse>(
      "memory/restore",
      {
        id: createdProject.entry.id,
        expectedRevision: archived.entry.revision,
        cwd: workspace,
      },
    )
    expect(restored.entry.status).toBe("active")
    expect(restored.stats.archivedCount).toBe(0)
    expect(restored.stats.projectCount).toBe(1)

    // Forget removes the disk file and records a tombstone.
    const forgotten = await rpc.call<MemoryForgetResponse>("memory/forget", {
      id: createdProject.entry.id,
      expectedRevision: restored.entry.revision,
      reason: "user_forget",
      cwd: workspace,
    })
    expect(forgotten.forgotten).toBe(true)
    expect(forgotten.entryId).toBe(createdProject.entry.id)
    expect(forgotten.stats.forgottenCount).toBe(1)
    expect(existsSync(entryDiskPath)).toBe(false)

    const withTombstones = await rpc.call<MemoryListResponse>("memory/list", {
      scope: "all",
      includeTombstones: true,
      cwd: workspace,
    })
    expect(
      withTombstones.entries.some((e) => e.id === createdProject.entry.id),
    ).toBe(false)
    expect(withTombstones.tombstones).toHaveLength(1)
    expect(withTombstones.tombstones?.[0]?.entryId).toBe(
      createdProject.entry.id,
    )
  })

  it("never turns a project memory approval into a global write without a project key", async () => {
    const workspace = await makeTempDir()
    const app = await createYakitoriApplication({
      rootDir: workspace,
      workspace,
      provider: "faux",
      mcp: false,
      skills: false,
      memory: { isEphemeralPath: () => true },
    })
    closeables.push(() => app.close())
    const memory = await app.memory.createRuntimePort({
      threadId: "ephemeral",
      mateId: app.activeMate.mateId,
      workingDirectory: workspace,
      isSideChat: false,
      isSubagent: false,
      isRestrictedChannel: false,
    })
    const tool = createMemoryTools().find(
      ({ toolName }) => toolName.name === "memory_remember",
    )
    if (!tool || typeof tool.approvalRequirement !== "function")
      throw new Error("Missing memory approval")
    const context = { workspaceRoot: workspace, memory }
    const input = { title: "Build", kind: "procedure", body: "Run locally" }
    expect(await tool.approvalRequirement(input, context)).toMatchObject({
      action: "memory_change",
      reason: expect.stringContaining("project"),
    })
    expect(await tool.execute(input, context)).toMatchObject({
      ok: false,
      code: "memory_project_unavailable",
    })
    expect(await memory.search({ query: "Build", scope: "global" })).toEqual([])
    expect(
      await tool.execute({ ...input, scope: "global" }, context),
    ).toMatchObject({ ok: true, output: { scope: "global" } })
  })

  it("handles staged sessionMode before thread persistence and enforces runtime port cache stability, revocation, and side-chat inheritance", async () => {
    const rootDir = await makeTempDir("yakitori-memory-port-")
    const workspace = join(rootDir, "workspace")
    await mkdir(workspace, { recursive: true })

    const app = await createYakitoriApplication({
      rootDir,
      workspace,
      provider: "faux",
      mcp: false,
      skills: false,
      memory: {
        isEphemeralPath: () => false,
      },
    })
    closeables.push(() => app.close())

    const { processor, dispose } = app.createMessageProcessor()
    closeables.push(dispose)
    const rpc = createRpcClient(processor)
    closeables.push(() => rpc.close())
    await rpc.initialize()

    const stagedThreadId = "thread_staged_before_persist"
    const sideThreadId = "thread_side_child"
    const subagentThreadId = "thread_subagent_child"

    // Default mode before anything is stored is "enabled".
    const defaultMode = await rpc.call<MemorySessionModeResponse>(
      "memory/sessionMode/get",
      { threadId: stagedThreadId },
    )
    expect(defaultMode).toEqual({
      threadId: stagedThreadId,
      mode: "enabled",
    })

    // Staged set BEFORE thread is persisted to SQLite sessions table.
    const stagedSet = await rpc.call<MemorySessionModeResponse>(
      "memory/sessionMode/set",
      { threadId: stagedThreadId, mode: "excluded" },
    )
    expect(stagedSet).toEqual({
      threadId: stagedThreadId,
      mode: "excluded",
    })

    // Root port respects staged excluded mode immediately.
    const rootPort = await app.memory.createRuntimePort({
      threadId: stagedThreadId,
      mateId: app.activeMate.mateId,
      workingDirectory: workspace,
      isSideChat: false,
      isSubagent: false,
      isRestrictedChannel: false,
    })
    expect(await rootPort.getCapabilities()).toEqual({
      canRead: false,
      canWrite: false,
    })
    expect(await rootPort.loadIndexSnapshot()).toBeUndefined()

    // Side chat inherits parent's excluded mode and never gets canWrite.
    const sidePort = await app.memory.createRuntimePort({
      threadId: sideThreadId,
      parentThreadId: stagedThreadId,
      mateId: app.activeMate.mateId,
      workingDirectory: workspace,
      isSideChat: true,
      isSubagent: false,
      isRestrictedChannel: false,
    })
    expect(await sidePort.getCapabilities()).toEqual({
      canRead: false,
      canWrite: false,
    })

    // Re-enable parent thread; root gets read+write, side chat & subagent get read-only.
    await rpc.call<MemorySessionModeResponse>("memory/sessionMode/set", {
      threadId: stagedThreadId,
      mode: "enabled",
    })
    expect(await rootPort.getCapabilities()).toEqual({
      canRead: true,
      canWrite: true,
    })
    expect(await sidePort.getCapabilities()).toEqual({
      canRead: true,
      canWrite: false,
    })

    const subagentPort = await app.memory.createRuntimePort({
      threadId: subagentThreadId,
      parentThreadId: stagedThreadId,
      mateId: app.activeMate.mateId,
      workingDirectory: workspace,
      isSideChat: false,
      isSubagent: true,
      isRestrictedChannel: false,
    })
    expect(await subagentPort.getCapabilities()).toEqual({
      canRead: true,
      canWrite: false,
    })

    // Seed an entry and take a snapshot.
    const firstEntry = await rootPort.remember({
      title: "First memory",
      body: "Original project fact.",
      kind: "project",
      scope: "project",
    })
    const snapshot = await rootPort.loadIndexSnapshot()
    expect(snapshot).toBeDefined()
    expect(snapshot?.projectIndex).toContain("First memory")
    expect(await rootPort.isGenerationValid(snapshot?.generation ?? "")).toBe(
      true,
    )

    // Adding a NEW memory entry keeps the existing snapshot generation valid
    // across resume (prompt-cache stability!).
    const secondEntry = await rootPort.remember({
      title: "Second memory",
      body: "Another note added later.",
      kind: "preference",
      scope: "global",
    })
    expect(secondEntry.scope).toBe("global")
    const resumedRootPort = await app.memory.createRuntimePort({
      threadId: stagedThreadId,
      mateId: app.activeMate.mateId,
      workingDirectory: workspace,
      isSideChat: false,
      isSubagent: false,
      isRestrictedChannel: false,
    })
    expect(
      await resumedRootPort.isGenerationValid(snapshot?.generation ?? ""),
    ).toBe(true)

    // Read returns metadata including ageDays and verificationRequired.
    const readResult = await resumedRootPort.read(firstEntry.id)
    expect(readResult).toBeDefined()
    expect(readResult?.entry.id).toBe(firstEntry.id)
    expect(readResult?.ageDays).toBe(0)
    expect(readResult?.verificationRequired).toBe(false)

    // Forgetting an entry IMMEDIATELY invalidates prior generations!
    await resumedRootPort.forget({
      idOrPath: firstEntry.id,
      reason: "user_forget",
    })
    expect(
      await resumedRootPort.isGenerationValid(snapshot?.generation ?? ""),
    ).toBe(false)

    // New snapshot after forget is valid and omits the forgotten entry.
    const refreshedSnapshot = await resumedRootPort.loadIndexSnapshot()
    expect(refreshedSnapshot).toBeDefined()
    expect(refreshedSnapshot?.generation).not.toBe(snapshot?.generation)
    expect(refreshedSnapshot?.projectIndex).toBeUndefined()
    expect(refreshedSnapshot?.globalIndex).toContain("Second memory")
    expect(
      await resumedRootPort.isGenerationValid(
        refreshedSnapshot?.generation ?? "",
      ),
    ).toBe(true)

    // Excluding the thread flips BOTH isGenerationValid and canRead to false
    // for the thread and its side chat!
    await rpc.call<MemorySessionModeResponse>("memory/sessionMode/set", {
      threadId: stagedThreadId,
      mode: "excluded",
    })
    expect(await resumedRootPort.getCapabilities()).toEqual({
      canRead: false,
      canWrite: false,
    })
    expect(
      await resumedRootPort.isGenerationValid(
        refreshedSnapshot?.generation ?? "",
      ),
    ).toBe(false)
    expect(await sidePort.getCapabilities()).toEqual({
      canRead: false,
      canWrite: false,
    })
    expect(
      await sidePort.isGenerationValid(refreshedSnapshot?.generation ?? ""),
    ).toBe(false)

    // Thread cleanup removes persisted mode row so default returns to "enabled".
    app.memory.onThreadDiscarded(stagedThreadId)
    expect(
      await rpc.call<MemorySessionModeResponse>("memory/sessionMode/get", {
        threadId: stagedThreadId,
      }),
    ).toEqual({
      threadId: stagedThreadId,
      mode: "enabled",
    })
  })
})
