// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SettingsPage } from "../../src/gui/components/settings-page.tsx"
import { translators } from "../../src/gui/i18n/messages.ts"
import { permissionPresentation } from "../../src/gui/permission-presentation.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import type {
  MemoryEntry,
  MemoryIndexStats,
  MemoryTombstone,
} from "../../src/protocol/memory.ts"
import type { MemoryListResponse } from "../../src/protocol/rpc-memory.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

const { request } = vi.hoisted(() => ({
  request:
    vi.fn<
      (method: string, params: Record<string, unknown>) => Promise<unknown>
    >(),
}))

vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

const baseStats: MemoryIndexStats = {
  globalBytes: 1536,
  globalMaxBytes: 8192,
  projectBytes: 512,
  projectMaxBytes: 8192,
  activeCount: 2,
  globalCount: 1,
  projectCount: 1,
  observationCount: 0,
  archivedCount: 0,
  forgottenCount: 1,
}

const initialEntry: MemoryEntry = {
  id: "mem_01",
  mateId: "default",
  scope: "global",
  relativePath: "global/prefer-pnpm.md",
  kind: "preference",
  title: "Use pnpm for workspace scripts",
  summary: "Always run pnpm instead of npm.",
  body: "Always run pnpm instead of npm in this repo.",
  origin: "user",
  userModified: true,
  status: "active",
  pinned: true,
  revision: 3,
  contentFingerprint: "abcdef1234567890",
  readCount: 4,
  createdAtMs: Date.now() - 3_600_000,
  updatedAtMs: Date.now() - 600_000,
}

const sampleTombstone: MemoryTombstone = {
  id: "tomb_01",
  mateId: "default",
  entryId: "mem_old_secret",
  externalIdentity: "chatgpt:mem-99",
  contentFingerprint: "deadbeef1234567890",
  reason: "user_forget",
  createdAtMs: Date.now() - 1_800_000,
}

function listResponse(
  overrides: Partial<MemoryListResponse> = {},
): MemoryListResponse {
  return {
    enabled: true,
    entries: [initialEntry],
    stats: baseStats,
    directory: {
      memoryRoot: "/Users/test/.yakitori/mates/default/memory",
      projectKey: "proj_yakitori",
      projectName: "yakitori",
      ephemeralWorkspace: false,
    },
    ...overrides,
  }
}

beforeEach(() => {
  setTestRendererState({
    ...createInitialSessionState(),
    settingsSection: "general",
    selectedSession: {
      id: "sess_1",
      rolloutId: "rollout_1",
      seq: 1,
      title: "Test session",
      createdAt: 1,
      updatedAt: 1,
      workingDirectory: "/repo/yakitori",
      projectId: "proj_yakitori",
    } as never,
  })
  request.mockReset()
})

afterEach(() => {
  cleanup()
})

async function openMemorySettings() {
  render(<SettingsPage />)
  fireEvent.click(screen.getByRole("button", { name: "Memory" }))
  await act(async () => {})
}

it("loads memories and renders entries, badges, and index stats", async () => {
  request.mockResolvedValueOnce(listResponse())
  await openMemorySettings()

  expect(request).toHaveBeenCalledWith("memory/list", {
    scope: "global",
    status: "active",
    cwd: "/repo/yakitori",
    projectId: "proj_yakitori",
  })
  expect(screen.getByText("Use pnpm for workspace scripts")).toBeTruthy()
  expect(screen.getByText("Hand-edited")).toBeTruthy()
  expect(screen.getByText("Pinned")).toBeTruthy()
  expect(screen.getByText("global/prefer-pnpm.md")).toBeTruthy()
  expect(screen.getByText("1.5 / 8.0 KB")).toBeTruthy()
  expect(screen.getByText("0.5 / 8.0 KB")).toBeTruthy()
  expect(
    screen.getByText("/Users/test/.yakitori/mates/default/memory"),
  ).toBeTruthy()
})

it("creates a memory entry via memory/create and updates the list", async () => {
  const createdEntry: MemoryEntry = {
    ...initialEntry,
    id: "mem_02",
    relativePath: "global/concise-replies.md",
    title: "Keep status updates concise",
    summary: "Prefer short bullet lists.",
    body: "Prefer short bullet lists in status updates.",
    pinned: false,
    userModified: false,
    revision: 1,
    readCount: 0,
  }
  const nextStats: MemoryIndexStats = {
    ...baseStats,
    activeCount: 3,
    globalCount: 2,
    globalBytes: 2048,
  }

  request.mockImplementation(async (method) => {
    if (method === "memory/list") return listResponse()
    if (method === "memory/create")
      return { entry: createdEntry, stats: nextStats }
    throw new Error(`Unexpected method ${method}`)
  })

  await openMemorySettings()
  fireEvent.click(screen.getByRole("button", { name: "New memory" }))

  fireEvent.change(screen.getByLabelText("Title"), {
    target: { value: "Keep status updates concise" },
  })
  fireEvent.change(screen.getByLabelText("Body"), {
    target: { value: "Prefer short bullet lists in status updates." },
  })

  expect(screen.getByText("44 / 4,096 B")).toBeTruthy()

  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  await act(async () => {})

  expect(request).toHaveBeenCalledWith("memory/create", {
    scope: "global",
    kind: "preference",
    title: "Keep status updates concise",
    body: "Prefer short bullet lists in status updates.",
    pinned: false,
    cwd: "/repo/yakitori",
    projectId: "proj_yakitori",
  })
  expect(screen.getByText("Keep status updates concise")).toBeTruthy()
  expect(screen.getByText("2.0 / 8.0 KB")).toBeTruthy()
})

it("switches to the Forgotten tab and renders tombstones", async () => {
  request.mockImplementation(async (method, params) => {
    if (method === "memory/list" && params.includeTombstones === true) {
      return listResponse({ entries: [], tombstones: [sampleTombstone] })
    }
    if (method === "memory/list") return listResponse()
    throw new Error(`Unexpected method ${method}`)
  })

  await openMemorySettings()
  fireEvent.click(screen.getByRole("tab", { name: /Forgotten/ }))
  await act(async () => {})

  expect(request).toHaveBeenLastCalledWith("memory/list", {
    scope: "all",
    includeTombstones: true,
    cwd: "/repo/yakitori",
    projectId: "proj_yakitori",
  })
  expect(screen.getByText("mem_old_secret")).toBeTruthy()
  expect(screen.getByText("Forgotten by user")).toBeTruthy()
  expect(screen.getByText("chatgpt:mem-99")).toBeTruthy()
})

it("requires inline two-step confirmation before calling memory/forget", async () => {
  const afterForgetStats: MemoryIndexStats = {
    ...baseStats,
    activeCount: 1,
    globalCount: 0,
    forgottenCount: 2,
  }
  request.mockImplementation(async (method) => {
    if (method === "memory/list") return listResponse()
    if (method === "memory/forget") {
      return {
        forgotten: true,
        entryId: initialEntry.id,
        stats: afterForgetStats,
      }
    }
    throw new Error(`Unexpected method ${method}`)
  })

  await openMemorySettings()

  fireEvent.click(screen.getByRole("button", { name: "Forget" }))
  expect(request).not.toHaveBeenCalledWith("memory/forget", expect.anything())

  fireEvent.click(screen.getByRole("button", { name: "Confirm forget" }))
  await act(async () => {})

  expect(request).toHaveBeenCalledWith("memory/forget", {
    id: initialEntry.id,
    expectedRevision: initialEntry.revision,
    reason: "user_forget",
    cwd: "/repo/yakitori",
    projectId: "proj_yakitori",
  })
  expect(screen.queryByText("Use pnpm for workspace scripts")).toBeNull()
})

it("presents memory_change permissions in English and Simplified Chinese", () => {
  expect(permissionPresentation("memory_change", translators.en)).toEqual({
    title: "Memory change",
    defaultReason: "Creates or forgets persistent Mate memory entries.",
  })
  expect(permissionPresentation("memory_change", translators["zh-CN"])).toEqual(
    {
      title: "记忆变更",
      defaultReason: "创建或遗忘持久化的 Mate 记忆条目。",
    },
  )
})
