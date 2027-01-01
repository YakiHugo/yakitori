import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { createUserInput } from "../../src/core/user-input.ts"
import type { AutomationDraft } from "../../src/protocol/automation.ts"
import type { StreamFn } from "../../src/runtime/index.ts"
import { createYakitoriApplication } from "../../src/server/application.ts"
import { nextOccurrence } from "../../src/server/automation-schedule.ts"

const draft: AutomationDraft = {
  name: "Review",
  prompt: "Review the last answer",
  trigger: { kind: "interval", minutes: 5 },
  target: "dedicated",
  access: "none",
  catchUp: false,
  notify: "failure",
}

async function fixture(stream: StreamFn) {
  const dir = await mkdtemp(join(tmpdir(), "yakitori-automation-"))
  const open = () =>
    createYakitoriApplication({
      rootDir: join(dir, "store"),
      workspace: dir,
      userConfigPath: join(dir, "config.toml"),
      approvalPolicy: "always_approve",
      provider: "faux",
      model: "faux-model",
      stream,
    })
  return { open, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

it("waits for a busy conversation, restricts the runtime turn, and only reacts to a human event once", async () => {
  const gate = Promise.withResolvers<void>()
  const seen: string[][] = []
  const env = await fixture(async function* (request) {
    seen.push((request.tools ?? []).map((tool) => tool.name))
    if (seen.length === 1) await gate.promise
    yield {
      type: "response",
      response: {
        stopReason: "end_turn",
        content: [{ type: "text", text: "Result" }],
      },
    }
  })
  const app = await env.open()
  try {
    const plans = app.handlers.automations
    if (!plans) throw new Error("Missing automations")
    const created = await app.handlers.createSession({ title: "Existing" })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const event = await plans.change({
      action: "create",
      draft: {
        ...draft,
        target: "existing",
        sessionId,
        trigger: { kind: "event", outcome: "completed", sessionId },
      },
    })
    const result = await app.handlers.admitInput({
      sessionId,
      requestId: "request_human",
      content: createUserInput("Hello"),
    })
    if (!result.ok) throw new Error(result.error.message)
    await expect.poll(() => seen.length).toBe(1)
    expect(seen[0]).not.toContain("manage_automation")
    await plans.change({ action: "run", id: event.plans[0]?.id, revision: 1 })
    await plans.tick()
    expect(plans.read().runs[0]?.status).toBe("queued")
    gate.resolve()
    await expect
      .poll(() => plans.read().runs.map((r) => r.status))
      .toEqual(["completed", "completed"])
    plans.completed(sessionId, "request_human")
    await plans.tick()
    expect(plans.read().runs).toHaveLength(2)
    expect(plans.read().runs[0]?.sourceSessionId).toBe(sessionId)
    expect(seen.slice(1)).toEqual([[], []])
  } finally {
    gate.resolve()
    await app.close()
    await env.cleanup()
  }
})

it("preserves skipped and caught-up occurrences across a restart without replaying a claimed turn", async () => {
  const tools: string[][] = []
  const env = await fixture(async function* (request) {
    tools.push((request.tools ?? []).map((t) => t.name))
    yield {
      type: "response",
      response: {
        stopReason: "end_turn",
        content: [{ type: "text", text: "Done" }],
      },
    }
  })
  let app = await env.open()
  try {
    const plans = app.handlers.automations
    if (!plans) throw new Error("Missing automations")
    const at = Date.now() + 60000
    for (const catchUp of [true, false])
      await plans.change({
        action: "create",
        draft: {
          ...draft,
          access: "read",
          trigger: { kind: "once", at },
          catchUp,
        },
      })
    await plans.tick(at + 180000)
    await expect
      .poll(() => plans.read().runs.map((r) => r.status))
      .toEqual(["skipped", "completed"])
    await app.close()
    app = await env.open()
    await app.handlers.automations?.tick(at + 360000)
    expect(app.handlers.automations?.read().runs.map((r) => r.status)).toEqual([
      "skipped",
      "completed",
    ])
    expect(tools).toEqual([["read_file"]])
    const sessionId = app.handlers.automations?.read().runs[1]?.sessionId
    expect(await app.handlers.mateMode({ sessionId })).toMatchObject({
      value: { available: false, mode: "normal" },
    })
    const human = await app.handlers.admitInput({
      sessionId,
      requestId: "request_followup",
      content: createUserInput("What changed?"),
    })
    if (!human.ok) throw new Error(human.error.message)
    await expect.poll(() => tools.at(-1)).toContain("exec_command")
    expect(tools.at(-1)).not.toContain("manage_automation")
  } finally {
    await app.close()
    await env.cleanup()
  }
})

it("permits an explicitly granted web search without exposing other automation tools", async () => {
  const tools: string[][] = []
  let answer = ""
  const env = await fixture(async function* (request) {
    tools.push((request.tools ?? []).map((tool) => tool.name))
    if (tools.length === 1) {
      yield {
        type: "response",
        response: {
          stopReason: "tool_use",
          content: [
            {
              type: "tool_call",
              id: "search_1",
              name: "web_search",
              input: { query: "release notes" },
            },
          ],
        },
      }
      return
    }
    answer = JSON.stringify(request.messages.find((m) => m.role === "tool"))
    yield {
      type: "response",
      response: {
        stopReason: "end_turn",
        content: [{ type: "text", text: "Done" }],
      },
    }
  })
  const app = await env.open()
  try {
    vi.stubEnv("EXA_API_KEY", "fixture")
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "fixture digest" }] },
      }),
    )
    const plans = app.handlers.automations
    if (!plans) throw new Error("Missing automations")
    const at = Date.now() + 60_000
    await plans.change({
      action: "create",
      draft: { ...draft, access: "web", trigger: { kind: "once", at } },
    })
    await plans.tick(at)
    await expect.poll(() => plans.read().runs[0]?.status).toBe("completed")
    expect(tools[0]).toEqual(["web_search"])
    expect(answer).toContain("fixture digest")
  } finally {
    vi.unstubAllEnvs()
    await app.close()
    await env.cleanup()
  }
})

it("respects the weekday and time zone across the US spring time change", () => {
  expect(
    nextOccurrence(
      { kind: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" },
      Date.parse("2026-03-06T14:00:00Z"),
    ),
  ).toBe(Date.parse("2026-03-09T13:00:00Z"))
})
