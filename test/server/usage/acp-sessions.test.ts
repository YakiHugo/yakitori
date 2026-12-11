import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { createAcpEngine } from "../../../src/server/engines/acp/adapter.ts"
import { createExternalSessionService } from "../../../src/server/external-session-service.ts"
import { readAcpUsageSessions } from "../../../src/server/usage/adapters/acp-sessions.ts"

it("reads per-prompt measurements and authored messages from the journal after the ACP engine closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-acp-usage-"))
  const database = join(root, "sessions.sqlite")
  const service = createExternalSessionService({
    database,
    engine: createAcpEngine({
      id: "fixture",
      command: process.execPath,
      args: [
        fileURLToPath(new URL("../../fixtures/acp/usage.mjs", import.meta.url)),
      ],
    }),
  })
  try {
    const session = await service.create({
      cwd: root,
      projectId: "project",
      title: "Test usage",
    })
    const send = (text: string) =>
      service.send(session.id, { requestId: text, text })
    const original = await send("hold")
    expect(original.status).toBe("accepted")
    expect(await send("steer")).toMatchObject({ ...original, steered: true })
    await expect
      .poll(() =>
        service
          .read(session.id)
          ?.requests.every((r) => r.status === "terminal"),
      )
      .toBe(true)
    for (const prompt of ["cost only", "unmetered"]) {
      expect((await send(prompt)).status).toBe("accepted")
      await expect
        .poll(() =>
          service
            .read(session.id)
            ?.requests.every((r) => r.status === "terminal"),
        )
        .toBe(true)
    }
    const inputs = service
      .read(session.id)
      ?.events.flatMap(({ createdAt, event }) =>
        event.type === "input.submitted" ? [createdAt] : [],
      )
    await service.close()
    using reader = new DatabaseSync(database, { readOnly: true })
    const sessions = readAcpUsageSessions(reader)
    expect(sessions).toMatchObject([
      {
        source: "acp:fixture",
        sessionId: session.id,
        engineSessionId: "opaque:remote/session",
        title: "Test usage",
        cwd: root,
        projectId: "project",
        startedAt: session.createdAt,
      },
    ])
    const [stored] = sessions
    if (!stored) throw new Error("Missing persisted ACP usage")
    const events = stored.events
    expect(
      events.filter((row) => row.messages === 1).map((row) => row.at),
    ).toEqual(inputs)
    expect(inputs).toHaveLength(4)
    const accounting = events.filter((row) => row.messages === 0)
    expect(accounting).toMatchObject([
      {
        provider: "fixture",
        model: "fixture-model",
        turns: 1,
        inputTokens: 90,
        outputTokens: 10,
        cacheReadInputTokens: 30,
        cacheWriteInputTokens: 0,
        reportedCostUsd: 0.25,
      },
      {
        model: "fixture-model",
        turns: 0,
        inputTokens: 19,
        outputTokens: 7,
        cacheReadInputTokens: 10,
        cacheWriteInputTokens: 2,
      },
      { turns: 1, inputTokens: 0, outputTokens: 0, reportedCostUsd: 0.1 },
      { turns: 1, inputTokens: 0, outputTokens: 0, unmetered: true },
    ])
    expect(accounting[1]).not.toHaveProperty("reportedCostUsd")
    expect(accounting[3]).not.toHaveProperty("reportedCostUsd")
  } finally {
    await service.close()
    await rm(root, { recursive: true, force: true })
  }
})
