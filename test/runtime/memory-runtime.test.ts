import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SessionStatus } from "../../src/core/session-io.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import type { ModelMessage } from "../../src/kernel/index.ts"
import type { MemoryEntry } from "../../src/protocol/memory.ts"
import {
  createMemorySection,
  filterRevokedMemoryMessages,
  type MemoryCapabilities,
  type MemoryContextSnapshot,
  type MemoryRuntimePort,
} from "../../src/runtime/extensions/memory.ts"
import {
  ModelStopReason,
  type ModelRequest,
  type ModelStreamEvent,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import {
  evaluateNonInteractiveToolPermission,
  resolveToolPermissionRequest,
} from "../../src/runtime/tool-permissions.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { captureStepContext } from "../../src/runtime/tools/spec-plan.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import {
  buildWorldState,
  diffWorldState,
  WorldStateSectionId,
} from "../../src/runtime/world-state.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createTestSessionStorage } from "../support/session-storage.ts"

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  )
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createScriptedStream(
  requests: ModelRequest[],
  reply = "done",
): StreamFn {
  return async function* (request): AsyncGenerator<ModelStreamEvent> {
    requests.push(request)
    yield {
      type: "delta",
      text: reply,
    }
    yield {
      type: "response",
      response: {
        stopReason: ModelStopReason.EndTurn,
        content: [{ type: "text", text: reply }],
        usage: { inputTokens: 100, outputTokens: 10 },
      },
    }
  }
}

function requireItem<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`Expected ${label} to be defined.`)
  return value
}

function memoryWorldStateMessages(
  messages: readonly ModelMessage[],
): readonly ModelMessage[] {
  return messages.filter(
    (message) =>
      (message.role === "developer" || message.role === "user") &&
      message.context?.type === "world_state" &&
      message.context.sectionId === WorldStateSectionId.Memory,
  )
}

function makeMemoryEntry(
  overrides: Partial<MemoryEntry> = {},
): MemoryEntry {
  return {
    id: "mem_1",
    mateId: "mate_1",
    scope: "project",
    projectKey: "proj_1",
    relativePath: "project/build-notes.md",
    kind: "project",
    title: "Build notes",
    summary: "Run pnpm test",
    body: "Use pnpm test for verification.",
    origin: "extracted",
    userModified: false,
    status: "active",
    pinned: false,
    revision: 1,
    contentFingerprint: "fp_1",
    readCount: 0,
    createdAtMs: Date.UTC(2026, 0, 1),
    updatedAtMs: Date.UTC(2026, 0, 2),
    ...overrides,
  }
}

describe("memory runtime", () => {
  it("reuses persisted MemoryContextSnapshot across SQLite resume without duplicate diffs even when new entries exist", async () => {
    const storageRoot = await createTempDir("yakitori-memory-storage-")
    const workspaceRoot = await createTempDir("yakitori-memory-ws-")
    const requests: ModelRequest[] = []

    let currentSnapshot: MemoryContextSnapshot = {
      schemaVersion: 1,
      mateId: "mate_1",
      projectKey: "proj_1",
      generation: "gen-1",
      globalIndex: "- [profile] Prefers concise responses",
      projectIndex: "- [project] Build uses pnpm",
    }
    const loadIndexSnapshot = vi.fn(async () => currentSnapshot)
    const isGenerationValid = vi.fn(async (gen: string) => gen === "gen-1")

    const makePort = (): MemoryRuntimePort => ({
      mateId: "mate_1",
      projectKey: "proj_1",
      getCapabilities: async () => ({ canRead: true, canWrite: true }),
      getPolicyRevision: async () => "policy-v1",
      loadIndexSnapshot,
      isGenerationValid,
      search: async () => [],
      read: async () => undefined,
      remember: async () => makeMemoryEntry(),
      forget: async () => ({ entryId: "mem_1", title: "Build notes" }),
    })

    // First process: fresh session loads gen-1 and persists it in worldStateBaseline.
    const store1 = await createTestSessionStorage({ root: storageRoot })
    const manager1 = new ThreadManager({
      store: store1,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createScriptedStream(requests, "first answer"),
          memoryPort: makePort(),
          loadProjectInstructions: async () => undefined,
          skills: false,
        }),
    })
    const created = await manager1.createThread({
      title: "Memory resume test",
      workingDirectory: workspaceRoot,
      mateId: "mate_1",
      mateRevisionId: "rev_1",
    })
    const started1 = await created.startIfIdle({
      content: inputFixture([{ type: "text", text: "hello" }]),
    })
    expect(started1.type).toBe("started")
    await expect.poll(() => created.status).toBe(SessionStatus.Idle)
    await manager1.shutdown()
    await store1.close()

    expect(loadIndexSnapshot).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(1)
    const firstRequest = requireItem(requests[0], "first request")
    expect(memoryWorldStateMessages(firstRequest.messages)).toHaveLength(1)

    // Underlying store adds a new entry (gen-2), while gen-1 remains valid (no forget/delete).
    currentSnapshot = {
      ...currentSnapshot,
      generation: "gen-2",
      projectIndex:
        "- [project] Build uses pnpm\n- [project] New unrelated memory",
    }

    // Second process: reopen real SQLite store with a fresh ThreadManager.
    const store2 = await createTestSessionStorage({ root: storageRoot })
    const manager2 = new ThreadManager({
      store: store2,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createScriptedStream(requests, "second answer"),
          memoryPort: makePort(),
          loadProjectInstructions: async () => undefined,
          skills: false,
        }),
    })
    const resumed = requireItem(
      await manager2.resumeThread(created.id),
      "resumed thread",
    )
    const started2 = await resumed.startIfIdle({
      content: inputFixture([{ type: "text", text: "follow up" }]),
    })
    expect(started2.type).toBe("started")
    await expect.poll(() => resumed.status).toBe(SessionStatus.Idle)
    await manager2.shutdown()

    expect(isGenerationValid).toHaveBeenCalledWith("gen-1")
    // Must reuse persisted gen-1 snapshot without calling loadIndexSnapshot again.
    expect(loadIndexSnapshot).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(2)
    const secondRequest = requireItem(requests[1], "second request")
    const secondMemoryMessages = memoryWorldStateMessages(
      secondRequest.messages,
    )
    expect(secondMemoryMessages).toHaveLength(1)
    const secondMemoryMsg = requireItem(
      secondMemoryMessages[0],
      "second memory message",
    )
    const secondMemoryText =
      secondMemoryMsg.role === "developer"
        ? secondMemoryMsg.content[0]?.text
        : undefined
    expect(secondMemoryText).toContain('<mate_memory generation="gen-1">')
    expect(secondMemoryText).not.toContain("New unrelated memory")
  })

  it("strips prior memory fragments from model and compaction requests when revoked or generation becomes invalid", async () => {
    const storageRoot = await createTempDir("yakitori-memory-revoke-")
    const workspaceRoot = await createTempDir("yakitori-memory-revoke-ws-")
    const requests: ModelRequest[] = []

    let capabilities: MemoryCapabilities = { canRead: true, canWrite: true }
    let policyRevision = "policy-v1"
    let validGen = "gen-1"
    let currentSnapshot: MemoryContextSnapshot | undefined = {
      schemaVersion: 1,
      mateId: "mate_1",
      projectKey: "proj_1",
      generation: "gen-1",
      globalIndex: "- [profile] Secret note",
    }

    const memoryPort: MemoryRuntimePort = {
      mateId: "mate_1",
      projectKey: "proj_1",
      getCapabilities: async () => capabilities,
      getPolicyRevision: async () => policyRevision,
      loadIndexSnapshot: async () => currentSnapshot,
      isGenerationValid: async (gen) => gen === validGen,
      search: async () => [],
      read: async () => undefined,
      remember: async () => makeMemoryEntry(),
      forget: async () => ({ entryId: "mem_1", title: "Build notes" }),
    }

    const store = await createTestSessionStorage({ root: storageRoot })
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createScriptedStream(requests, "ok"),
          memoryPort,
          loadProjectInstructions: async () => undefined,
          skills: false,
        }),
    })
    const thread = await manager.createThread({
      title: "Revocation test",
      workingDirectory: workspaceRoot,
      mateId: "mate_1",
      mateRevisionId: "rev_1",
    })

    // Turn 1: gen-1 injected and visible to model.
    await thread.startIfIdle({
      content: inputFixture([{ type: "text", text: "turn 1" }]),
    })
    await expect.poll(() => thread.status).toBe(SessionStatus.Idle)
    const req1 = requireItem(requests[0], "turn 1 request")
    expect(memoryWorldStateMessages(req1.messages)).toHaveLength(1)
    expect(req1.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        "memory_search",
        "memory_read",
        "memory_remember",
        "memory_forget",
      ]),
    )

    // Turn 2: generation invalidated (e.g. an entry was forgotten) and replaced by gen-2.
    validGen = "gen-2"
    policyRevision = "policy-v2"
    currentSnapshot = {
      schemaVersion: 1,
      mateId: "mate_1",
      projectKey: "proj_1",
      generation: "gen-2",
      globalIndex: "- [profile] Redacted safe note",
    }
    await thread.startIfIdle({
      content: inputFixture([{ type: "text", text: "turn 2" }]),
    })
    await expect.poll(() => thread.status).toBe(SessionStatus.Idle)
    const req2 = requireItem(requests[1], "turn 2 request")
    const turn2Memory = memoryWorldStateMessages(req2.messages)
    expect(turn2Memory).toHaveLength(1)
    const turn2Msg = requireItem(turn2Memory[0], "turn 2 memory message")
    const turn2Text =
      turn2Msg.role === "developer" ? turn2Msg.content[0]?.text : undefined
    expect(turn2Text).toContain('<mate_memory generation="gen-2">')
    expect(turn2Text).not.toContain("Secret note")

    // Turn 3: memory access revoked completely (thread disabled/excluded).
    capabilities = { canRead: false, canWrite: false }
    policyRevision = "policy-v3"
    await thread.startIfIdle({
      content: inputFixture([{ type: "text", text: "turn 3" }]),
    })
    await expect.poll(() => thread.status).toBe(SessionStatus.Idle)
    const req3 = requireItem(requests[2], "turn 3 request")
    expect(memoryWorldStateMessages(req3.messages)).toHaveLength(0)
    expect(req3.tools.map((t) => t.name)).not.toContain("memory_search")
    expect(req3.tools.map((t) => t.name)).not.toContain("memory_remember")

    // Manual compaction while revoked must ALSO strip prior memory fragments from compaction request!
    await thread.compact("compact_after_revoke")
    await expect.poll(() => thread.status).toBe(SessionStatus.Idle)
    const compactionRequest = requireItem(requests[3], "compaction request")
    expect(compactionRequest.compaction).toBe("local")
    expect(memoryWorldStateMessages(compactionRequest.messages)).toHaveLength(0)

    await manager.shutdown()
  })

  it("filters revoked memory messages directly with filterRevokedMemoryMessages", () => {
    const messages: ModelMessage[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "developer",
        content: [
          {
            type: "text",
            text: '<mate_memory generation="gen-1">\nold\n</mate_memory>',
          },
        ],
        context: {
          type: "world_state",
          sectionId: WorldStateSectionId.Memory,
          revision: "r1",
        },
      },
      {
        role: "developer",
        content: [
          {
            type: "text",
            text: '<mate_memory generation="gen-2">\nnew\n</mate_memory>',
          },
        ],
        context: {
          type: "world_state",
          sectionId: WorldStateSectionId.Memory,
          revision: "r2",
        },
      },
    ]

    expect(filterRevokedMemoryMessages(messages, { canRead: false })).toEqual([
      messages[0],
    ])
    expect(
      filterRevokedMemoryMessages(messages, {
        canRead: true,
        validGeneration: "gen-2",
      }),
    ).toEqual([messages[0], messages[2]])
  })

  it("enforces memory_change approval under auto_file_tools and denies in non-interactive modes", () => {
    const requirement = {
      kind: "approval",
      action: "memory_change",
      subject: "Build notes",
      reason: "Save project memory",
    } as const

    expect(
      resolveToolPermissionRequest(requirement, "always_approve"),
    ).toBeUndefined()
    expect(
      resolveToolPermissionRequest(requirement, "auto_file_tools"),
    ).toEqual({
      kind: "tool",
      action: "memory_change",
      subject: "Build notes",
      reason: "Save project memory",
    })
    expect(
      evaluateNonInteractiveToolPermission(requirement, "noninteractive-auto"),
    ).toEqual({
      decision: "deny",
      reason: expect.stringContaining("memory_change"),
    })
    expect(
      evaluateNonInteractiveToolPermission(requirement, "noninteractive-deny"),
    ).toEqual({
      decision: "deny",
      reason: expect.stringContaining("memory_change"),
    })
  })

  it("gates memory tools by memoryCapabilities and hides all tools in chat_only", async () => {
    const registry = createToolRegistry()
    const enabledTools = registry.trustedToolNames()
    expect(enabledTools).toEqual(
      expect.arrayContaining([
        "memory_search",
        "memory_read",
        "memory_remember",
        "memory_forget",
      ]),
    )

    const selection = { provider: "faux", model: "scripted" }
    const config = SessionConfiguration.create({
      selection,
      workspaceRoot: "/workspace",
      enabledTools,
      approvalPolicy: "always_approve",
      promptCacheKey: "mem-cap",
    }).resolveStep(selection)

    const noneStep = captureStepContext({ registry, configuration: config })
    expect(noneStep.toolRouter.definitions.map((t) => t.name)).not.toEqual(
      expect.arrayContaining(["memory_search"]),
    )

    const readOnlyStep = captureStepContext({
      registry,
      configuration: config,
      memoryCapabilities: { canRead: true, canWrite: false },
    })
    const readOnlyNames = readOnlyStep.toolRouter.definitions.map((t) => t.name)
    expect(readOnlyNames).toEqual(
      expect.arrayContaining(["memory_search", "memory_read"]),
    )
    expect(readOnlyNames).not.toContain("memory_remember")
    expect(readOnlyNames).not.toContain("memory_forget")

    const readWriteStep = captureStepContext({
      registry,
      configuration: config,
      memoryCapabilities: { canRead: true, canWrite: true },
    })
    expect(
      readWriteStep.toolRouter.definitions.map((t) => t.name),
    ).toEqual(
      expect.arrayContaining([
        "memory_search",
        "memory_read",
        "memory_remember",
        "memory_forget",
      ]),
    )

    // chat_only model policy hides all tools including memory tools.
    const chatStep = captureStepContext({
      registry,
      configuration: {
        ...config,
        modelInfo: {
          ...config.modelInfo,
          toolPolicy: "chat_only",
        },
      },
      memoryCapabilities: { canRead: true, canWrite: true },
    })
    expect(chatStep.toolRouter.modelDefinitions).toEqual([])

    await Promise.all([
      noneStep.toolRouter.release(),
      readOnlyStep.toolRouter.release(),
      readWriteStep.toolRouter.release(),
      chatStep.toolRouter.release(),
    ])
    await registry.dispose()
  })

  it("computes verificationRequired in memory_read and fails closed when write capability flips mid-turn", async () => {
    let canWrite = true
    const staleProject = makeMemoryEntry({ id: "mem_proj", kind: "project" })
    const oldPreference = makeMemoryEntry({
      id: "mem_pref",
      kind: "preference",
    })
    const rememberSpy = vi.fn(async () => staleProject)
    const forgetSpy = vi.fn(async () => ({
      entryId: "mem_proj",
      title: "Build notes",
    }))

    const port: MemoryRuntimePort = {
      mateId: "mate_1",
      projectKey: "proj_1",
      getCapabilities: async () => ({ canRead: true, canWrite }),
      getPolicyRevision: async () => "rev-1",
      loadIndexSnapshot: async () => undefined,
      isGenerationValid: async () => true,
      search: async () => [],
      read: async (id) =>
        id === "mem_proj"
          ? { entry: staleProject, ageDays: 5, verificationRequired: false }
          : id === "mem_pref"
            ? { entry: oldPreference, ageDays: 10, verificationRequired: false }
            : undefined,
      remember: rememberSpy,
      forget: forgetSpy,
    }

    const registry = createToolRegistry()
    const selection = { provider: "faux", model: "scripted" }
    const config = SessionConfiguration.create({
      selection,
      workspaceRoot: "/workspace",
      enabledTools: registry.trustedToolNames(),
      approvalPolicy: "auto_file_tools",
      promptCacheKey: "mem-exec",
    }).resolveStep(selection)
    const step = captureStepContext({
      registry,
      configuration: config,
      memoryCapabilities: { canRead: true, canWrite: true },
      memoryPort: port,
    })

    // Volatile kind older than 2 days forces verificationRequired: true.
    const projRead = await step.toolRouter.execute(
      "memory_read",
      { id_or_path: "mem_proj" },
      { workspaceRoot: "/workspace" },
    )
    expect(projRead.ok).toBe(true)
    if (projRead.ok) {
      expect(projRead.output).toMatchObject({
        id: "mem_proj",
        ageDays: 5,
        verificationRequired: true,
        origin: "extracted",
        userModified: false,
      })
    }

    // Stable preference kind respects verificationRequired: false.
    const prefRead = await step.toolRouter.execute(
      "memory_read",
      { id_or_path: "mem_pref" },
      { workspaceRoot: "/workspace" },
    )
    expect(prefRead.ok).toBe(true)
    if (prefRead.ok) {
      expect(prefRead.output).toMatchObject({
        id: "mem_pref",
        ageDays: 10,
        verificationRequired: false,
      })
    }

    // Flip canWrite to false mid-turn -> remember and forget must fail closed without mutating!
    canWrite = false
    const rememberBlocked = await step.toolRouter.execute(
      "memory_remember",
      { title: "Note", body: "Body", kind: "project" },
      { workspaceRoot: "/workspace", threadId: "t1", turnId: "turn1" },
    )
    expect(rememberBlocked).toMatchObject({
      ok: false,
      code: "memory_write_disabled",
    })
    const forgetBlocked = await step.toolRouter.execute(
      "memory_forget",
      { id_or_path: "mem_proj" },
      { workspaceRoot: "/workspace" },
    )
    expect(forgetBlocked).toMatchObject({
      ok: false,
      code: "memory_write_disabled",
    })
    expect(rememberSpy).not.toHaveBeenCalled()
    expect(forgetSpy).not.toHaveBeenCalled()

    await step.toolRouter.release()
    await registry.dispose()
  })

  it("updates tool guidance when memory_search is exposed and preserves RFC 7386-safe memory section snapshots", () => {
    const sessionConfig = SessionConfiguration.create({
      promptCacheKey: "mem-ws",
      selection: { provider: "codex", model: "gpt-5.6-sol" },
      workspaceRoot: "/workspace",
      enabledTools: ["memory_search"],
      approvalPolicy: "always_approve",
    }).resolveStep({ provider: "codex", model: "gpt-5.6-sol" })

    const withMemory = diffWorldState(
      undefined,
      buildWorldState({
        configuration: sessionConfig,
        environment: {
          workspaceRoot: "/workspace",
          workingDirectory: "/workspace",
          isGitRepository: true,
          platform: "darwin",
          osVersion: "test",
          currentDate: "2026-08-21",
          timezone: "Asia/Shanghai",
        },
        extensionSections: [createMemorySection(undefined)],
      }),
    )
    const toolsText = withMemory?.fragments.find(
      (fragment) => fragment.id === WorldStateSectionId.Tools,
    )?.text
    expect(toolsText).toContain(
      "Mate memory is exposed via <mate_memory> and memory tools.",
    )
    expect(toolsText).not.toContain("memory stores, and integrations are not")
    expect(withMemory?.snapshot.memory).toEqual({ revoked: true })
  })

  it("upgrades complete pre-memory default snapshots while leaving custom allowlists untouched", () => {
    const preMemoryApplicationDefaults = [
      "read_file",
      "skill",
      "view_image",
      "read_document",
      "run_script",
      "grep",
      "glob",
      "edit_file",
      "write_file",
      "apply_patch",
      "exec_command",
      "write_stdin",
      "web_fetch",
      "web_search",
      "create_visualization",
      "request_user_input_async",
      "spawn_agent",
      "send_message",
      "followup_task",
      "wait_agent",
      "interrupt_agent",
      "list_agents",
      "list_models",
      "create_thread",
      "list_threads",
      "read_thread",
      "send_message_to_thread",
      "wait_threads",
      "configure_model_sources",
    ]
    const upgraded = SessionConfiguration.restore(
      SessionConfiguration.create({
        selection: { provider: "faux", model: "scripted" },
        workspaceRoot: "/workspace",
        promptCacheKey: "pre-memory",
        enabledTools: preMemoryApplicationDefaults,
        approvalPolicy: "always_approve",
      }).snapshot,
    )
    expect(upgraded.snapshot.enabledTools).toEqual([
      ...preMemoryApplicationDefaults,
      "memory_search",
      "memory_read",
      "memory_remember",
      "memory_forget",
    ])
    // Idempotent on subsequent restore.
    expect(
      SessionConfiguration.restore(upgraded.snapshot).snapshot.enabledTools,
    ).toEqual(upgraded.snapshot.enabledTools)

    // Custom allowlist stays untouched.
    const custom = ["read_file", "grep", "create_visualization"]
    expect(
      SessionConfiguration.restore(
        SessionConfiguration.create({
          selection: { provider: "faux", model: "scripted" },
          workspaceRoot: "/workspace",
          promptCacheKey: "custom-allowlist",
          enabledTools: custom,
          approvalPolicy: "always_approve",
        }).snapshot,
      ).snapshot.enabledTools,
    ).toEqual(custom)
  })
})
