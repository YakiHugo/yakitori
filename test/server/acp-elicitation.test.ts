import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { expect, it, vi } from "vitest"
import { createAcpEngine } from "../../src/server/engines/acp/adapter.ts"
import { acpElicitationParams } from "../../src/server/engines/acp/elicitation.ts"
import type { EngineEvent } from "../../src/server/engines/engine.ts"
import { createElicitationBroker } from "../../src/server/user-interactions.ts"

const fixture = fileURLToPath(
  new URL("../fixtures/acp/elicitation.mjs", import.meta.url),
)
const localId = "yakitori-session"
async function setup(duringBind?: "new" | "load") {
  const broker = createElicitationBroker()
  const adapter = createAcpEngine({
    id: "agy",
    command: process.execPath,
    args: duringBind ? [fixture, "during-bind"] : [fixture],
    elicit: (id, params, signal, turn) =>
      broker.request(id, "Antigravity", params, signal, turn),
  })
  const target = { appSessionId: localId, cwd: tmpdir() }
  const binding =
    duringBind === "load"
      ? await adapter.attachSession({
          ...target,
          engineSessionId: "fixture-session",
        })
      : await adapter.bind(target)
  const events: EngineEvent[] = []
  adapter.subscribe(binding, (event) => events.push(event))
  return {
    broker,
    adapter,
    binding,
    events,
    send: (text: string) => adapter.send(binding, { requestId: text, text }),
  }
}

it.each([
  "new",
  "load",
] as const)("cancels an unroutable question during session/%s and admits live questions after binding", async (phase) => {
  const { adapter, broker, send } = await setup(phase)
  try {
    expect(broker.list(localId)).toEqual([])
    await send("form")
    await vi.waitFor(() => expect(broker.list(localId)).toHaveLength(1))
  } finally {
    await adapter.close()
  }
  expect(broker.list(localId)).toEqual([])
})

it("routes native Antigravity choices by opaque ID and keeps mismatched session requests out of the broker", async () => {
  const { adapter, broker, events, send } = await setup()
  try {
    const result = await send("choice")
    if (result.status !== "accepted") throw new Error(result.reason)
    const choice = await vi.waitFor(() => {
      const pending = broker.list(localId)[0]
      if (!pending) throw new Error("Waiting for a choice")
      return pending
    })
    expect(choice.turn).toEqual({ id: result.turnId, background: false })
    expect(events.some((event) => event.type === "permission.requested")).toBe(
      false,
    )
    expect(() =>
      broker.resolve(localId, choice.requestId, {
        action: "accept",
        content: { optionId: "Same" },
      }),
    ).toThrow()
    broker.resolve(localId, choice.requestId, {
      action: "accept",
      content: { optionId: " 2 " },
    })
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.update",
          update: expect.objectContaining({
            content: {
              type: "text",
              text: '{"outcome":{"outcome":"selected","optionId":" 2 "}}',
            },
          }),
        }),
      ),
    )
    await send("wrong-session")
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "session.update",
          update: expect.objectContaining({
            content: { type: "text", text: '{"action":"cancel"}' },
          }),
        }),
      ),
    )
    expect(broker.list(localId)).toEqual([])
  } finally {
    await adapter.close()
  }
})

it("keeps a background URL pending across foreground cancellation and expires it on disconnect", async () => {
  const { adapter, binding, broker, events, send } = await setup()
  try {
    await send("background-url")
    await vi.waitFor(() => expect(broker.list(localId)).toHaveLength(1))
    const background = broker.list(localId)[0]
    if (!background) throw new Error("Missing background URL")
    expect(background.turn?.background).toBe(true)
    expect(background.params.mode).toBe("url")
    const foreground = await send("form")
    if (foreground.status !== "accepted") throw new Error(foreground.reason)
    await vi.waitFor(() => expect(broker.list(localId)).toHaveLength(2))
    await adapter.cancel(binding, foreground.turnId)
    expect(broker.list(localId)).toEqual([background])
    await vi.waitFor(() =>
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "turn.status",
          turnId: foreground.turnId,
          status: "cancelled",
        }),
      ),
    )
    await send("disconnect")
    await vi.waitFor(() => expect(broker.list(localId)).toEqual([]))
    expect(() =>
      broker.resolve(localId, background.requestId, { action: "accept" }),
    ).toThrow("no longer")
    expect(JSON.stringify(events)).not.toContain("state=private")
  } finally {
    await adapter.close()
  }
})

it("declines unsupported form constraints and rejects URLs that cannot be opened in a browser", () => {
  expect(
    acpElicitationParams({
      mode: "form",
      message: "Enter a name",
      requestedSchema: {
        type: "object",
        properties: { name: { type: "string", pattern: "^project-" } },
      },
    }),
  ).toBeUndefined()
  for (const url of [
    "file:///private/test",
    "https://user:secret@example.test/",
    "javascript:alert(1)",
  ])
    expect(() =>
      acpElicitationParams({
        mode: "url",
        message: "Open",
        elicitationId: "other",
        url,
      }),
    ).toThrow(/^Expected an HTTP\(S\) elicitation URL and ID$/)
})
