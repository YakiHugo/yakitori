import { existsSync } from "node:fs"
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest"
import type { TokenUsage } from "../../src/kernel/index.ts"
import { EngineRegistry } from "../../src/server/engine-registry.ts"
import { EngineConfigUnavailableError } from "../../src/server/engines/engine.ts"
import { createAcpGoalReviewer } from "../../src/server/engines/goal-review.ts"
import { initializeExternalSessionTables } from "../../src/server/external-session-schema.ts"
import { initializeSidebarTables } from "../../src/server/session-directory.ts"
import {
  createSqliteProjectStore,
  initializeProjectTables,
} from "../../src/server/sqlite-project-store.ts"
import { createElicitationBroker } from "../../src/server/user-interactions.ts"

const fixture = fileURLToPath(
  new URL("../fixtures/acp/goal-review.mjs", import.meta.url),
)
const reviewer = {
  kind: "acp",
  engineId: "fixture",
  model: { configId: "brain", value: "flagship" },
  effort: { configId: "depth", value: "high" },
} as const

let workspace: string
let trace: string
beforeEach(async () => {
  workspace = await realpath(
    await mkdtemp(join(tmpdir(), "yakitori-acp-review-test-")),
  )
  trace = join(workspace, "trace")
})
afterEach(async () => {
  await rm(workspace, { recursive: true, force: true })
})

type RecordLine = {
  method: string
  params: Record<string, unknown>
  mode: number
  pid: number
  cwd: string
}
async function records(): Promise<RecordLine[]> {
  return (await readFile(trace, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
}

function setup(stage = "success", args: string[] = []) {
  const controller = new AbortController()
  const samples: TokenUsage[] = []
  const input = {
    reviewer,
    prompt: "Check the evidence.",
    signal: controller.signal,
    onUsage: async (usage: TokenUsage) => {
      samples.push(usage)
    },
  }
  const run = createAcpGoalReviewer(async () => ({
    command: process.execPath,
    args: [fixture, stage, ...args],
    cwd: workspace,
    env: { REVIEW_TRACE: trace },
  }))
  return { controller, samples, input, run }
}

it("uses a private ACP session with the selected model and dependent effort, without exposing review conversations", async () => {
  const db = new DatabaseSync(":memory:")
  initializeExternalSessionTables(db)
  initializeProjectTables(db)
  initializeSidebarTables(db)
  const registry = new EngineRegistry({
    database: db,
    projectStore: createSqliteProjectStore(db),
    workspace,
    configPath: join(workspace, "config.toml"),
    overrides: [
      {
        id: "fixture",
        label: "Review",
        command: process.execPath,
        args: [fixture, "success"],
        env: { REVIEW_TRACE: trace },
      },
      {
        id: "disabled",
        label: "Disabled",
        command: process.execPath,
        enabled: false,
      },
    ],
    readSettings: async () => undefined,
    openSessionMcp: async () => {
      throw new Error("No MCP bridge expected")
    },
    shellEnv: {
      probe: async () => "ready",
      shellName: async () => "sh",
      shellSnapshot: async () => undefined,
      commandEnvironment: async () => ({ shell: "sh", env: {}, warnings: [] }),
    },
    elicitations: createElicitationBroker(),
    changed: () => {},
    reportReloadError: () => {},
  })
  try {
    await registry.reload()
    const run = createAcpGoalReviewer((id, cwd) =>
      registry.resolveGoalReviewCommand(id, cwd),
    )
    const { input, samples } = setup()
    await expect(
      run({ ...input, reviewer: { ...reviewer, engineId: "disabled" } }),
    ).rejects.toThrow(/not configured/)
    await expect(run(input)).resolves.toBe("flagship high")
    expect(samples).toEqual([
      {
        inputTokens: 12,
        outputTokens: 5,
        cacheReadInputTokens: 3,
        cacheWriteInputTokens: 0,
      },
    ])
    const frames = await records()
    const cwd = frames[0]?.cwd
    assert.isDefined(cwd)
    expect(cwd).not.toBe(workspace)
    expect(frames[0]?.mode).toBe(0o500)
    expect(existsSync(cwd)).toBe(false)
    expect(frames.map(({ method }) => method)).toEqual([
      "initialize",
      "session/new",
      "session/set_config_option",
      "session/set_config_option",
      "session/prompt",
      "session/close",
      "session/delete",
    ])
    expect(frames[0]?.params.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    })
    expect(frames[1]?.params).toEqual({ cwd, mcpServers: [] })
    expect(frames[4]?.params).toEqual({
      sessionId: "temporary-review",
      prompt: [{ type: "text", text: input.prompt }],
    })
    expect(registry.list()).toEqual([])
    const history = await registry.listHistory("fixture", undefined, true)
    expect(history.sessions.map(({ title }) => title)).toEqual([
      "Existing conversation",
    ])
  } finally {
    await registry.close()
    db.close()
  }
})

it("retains the verdict or configuration error when remote cleanup fails", async () => {
  const { run, input } = setup("cleanup-error")
  await expect(run(input)).resolves.toBe("flagship high")
  expect((await records()).slice(-2).map(({ method }) => method)).toEqual([
    "session/close",
    "session/delete",
  ])
  await expect(
    run({
      ...input,
      reviewer: { ...reviewer, model: { configId: "brain", value: "removed" } },
    }),
  ).rejects.toBeInstanceOf(EngineConfigUnavailableError)
})

it("applies an advertised legacy ACP model without inventing an effort", async () => {
  const { input, run } = setup("legacy")
  await expect(
    run({
      ...input,
      reviewer: {
        kind: "acp",
        engineId: "fixture",
        model: { configId: "model", value: "flagship" },
      },
    }),
  ).resolves.toBe("flagship low")
})

it.each([
  "ignore-effort",
  "reset-model",
  "unsafe-mode",
])("does not send evidence after %s during configuration", async (stage) => {
  const { run, input } = setup(stage)
  await expect(run(input)).rejects.toThrow(/setting|permission/)
  expect((await records()).map((frame) => frame.method)).not.toContain(
    "session/prompt",
  )
})

it("never applies a permission control presented as reasoning effort", async () => {
  const { run, input } = setup()
  await expect(
    run({
      ...input,
      reviewer: {
        ...reviewer,
        effort: { configId: "approval", value: "full-access" },
      },
    }),
  ).rejects.toThrow(/approval/)
  const frames = await records()
  expect(
    frames.some(
      (frame) =>
        frame.params.configId === "approval" ||
        frame.method === "session/prompt",
    ),
  ).toBe(false)
})

it.each([
  "--dangerously-skip-permissions=true",
  "--permission-mode=bypassPermissions",
  "--approval-mode=auto_edit",
  "--allow-tool=write",
  "-y",
  "--yolo",
  "--full-auto",
])("rejects unsafe launch option %s before starting a process", async (option) => {
  const { run, input } = setup("success", [option])
  await expect(run(input)).rejects.toThrow(/automatic approval/)
  expect(existsSync(trace)).toBe(false)
})

it("rejects inherited automatic permission settings before starting the engine", async () => {
  const run = createAcpGoalReviewer(async () => ({
    command: process.execPath,
    args: [fixture, "success"],
    env: { REVIEW_TRACE: trace, ACP_PERMISSION_MODE: "acceptEdits" },
  }))
  await expect(run(setup().input)).rejects.toThrow(/automatic approval/)
  expect(existsSync(trace)).toBe(false)
})

it.each([
  "permission",
  "write",
  "tool",
  "drift",
  "drift-mode",
  "drift-model",
])("fails closed on %s during a review", async (stage) => {
  const { run, input } = setup(stage)
  await expect(run(input)).rejects.toThrow(/permission|tool|setting/)
  const [frame] = await records()
  assert.isDefined(frame)
  expect(existsSync(frame.cwd)).toBe(false)
})

it.each([
  "refusal",
  "empty",
])("charges available usage for %s but cannot certify a goal", async (stage) => {
  const { run, input, samples } = setup(stage)
  await expect(run(input)).rejects.toThrow(/complete text/)
  expect(samples).toMatchObject([{ inputTokens: 12, outputTokens: 5 }])
})

it("keeps external engine diagnostics out of persistent review reasons", async () => {
  const { run, input } = setup("rpc-error")
  await expect(run(input)).rejects.toMatchObject({
    message: "ACP goal review failed (RPC -32603).",
  })
})

it("kills a stalled review and removes the temporary directory on cancellation", async () => {
  const { run, input, controller } = setup("hang")
  const pending = run(input)
  try {
    const active = await vi.waitFor(
      async () => {
        const prompt = (await records()).find(
          (frame) => frame.method === "session/prompt",
        )
        if (!prompt) throw new Error("Prompt is not running yet.")
        return prompt
      },
      { timeout: 3000 },
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(() => process.kill(active.pid, 0)).toThrow()
    expect(existsSync(active.cwd)).toBe(false)
  } finally {
    controller.abort()
    await Promise.allSettled([pending])
  }
})
