import {
  directEngine,
  modelControls,
  required,
  row,
  rows,
  type DirectConnection,
  type Launch,
} from "../direct.ts"
import { OpenCodeServer } from "./server.ts"
import { openCodeHistory, OpenCodeTurn } from "./turn.ts"

async function catalog(server: OpenCodeServer, cwd: string) {
  const result = row(await server.json(cwd, "/provider"))
  if (!Array.isArray(result.connected))
    throw new Error("Expected OpenCode provider list.")
  const connected = new Set(result.connected)
  const models = rows(result.all)
    .filter((provider) => connected.has(provider.id))
    .flatMap((provider) =>
      Object.entries(row(provider.models)).map(([modelID, data]) => {
        const providerID = required(provider.id)
        return {
          model: { providerID, modelID },
          label: `${provider.name ?? providerID} / ${row(data).name ?? modelID}`,
          value: `${providerID}/${modelID}`,
        }
      }),
    )
  const controls = modelControls([
    { label: "OpenCode", value: "default" },
    ...models.map(({ value, label }) => ({ value, label })),
  ])
  return { controls, models }
}

export function createOpenCodeEngine(id: string, launch: Launch) {
  let server: OpenCodeServer | undefined
  let starting: Promise<OpenCodeServer> | undefined
  let closed = false
  async function open() {
    const command = await launch()
    if (closed) throw new Error("OpenCode is closed.")
    const instance = new OpenCodeServer(command)
    server = instance
    try {
      await instance.ready
      return instance
    } catch (error) {
      await instance.close()
      throw error
    }
  }
  function connect() {
    if (closed) throw new Error("OpenCode is closed.")
    if (!starting || (server && !server.connected)) {
      server = undefined
      const attempt = open()
      starting = attempt
      void attempt.catch(() => {
        if (starting === attempt) starting = undefined
      })
    }
    return starting
  }
  return directEngine(id, "opencode-http", {
    async catalog(cwd) {
      const instance = await connect()
      const { controls } = await catalog(instance, cwd ?? "")
      return { controls, agentVersion: await instance.ready }
    },
    async listSessions({ cwd }) {
      const instance = await connect()
      const sessions = rows(
        await instance.json(cwd ?? "", "/session?roots=true"),
      )
      return {
        historyAccess: "load",
        sessions: sessions
          .filter((session) => !session.parentID && !row(session.time).archived)
          .map((session) => ({
            engineSessionId: required(session.id),
            cwd: required(session.directory),
            ...(typeof session.title === "string" && { title: session.title }),
            updatedAt: new Date(
              Number(row(session.time).updated),
            ).toISOString(),
          })),
      }
    },
    async open(
      { cwd, engineSessionId, recordIntent },
      attach,
    ): Promise<DirectConnection> {
      const instance = await connect()
      const { controls, models } = await catalog(instance, cwd)
      recordIntent?.()
      const session = row(
        engineSessionId
          ? await instance.json(
              cwd,
              `/session/${encodeURIComponent(engineSessionId)}`,
            )
          : await instance.json(cwd, "/session", {}),
      )
      if (session.directory !== cwd || session.parentID)
        throw new Error("Unexpected OpenCode workspace or session.")
      const sessionId = required(session.id)
      if (engineSessionId && sessionId !== engineSessionId)
        throw new Error("OpenCode returned a different session.")
      const history = attach
        ? openCodeHistory(
            session,
            await instance.json(
              cwd,
              `/session/${encodeURIComponent(sessionId)}/message`,
            ),
          )
        : undefined
      let active: OpenCodeTurn | undefined
      let completion: Promise<void> | undefined
      return {
        engineSessionId: sessionId,
        controls,
        ...(history && { history }),
        connected: () => instance.connected,
        start(turn, text, value) {
          active = new OpenCodeTurn(instance, cwd, sessionId, turn)
          completion = active.run(
            text,
            models.find((model) => model.value === value)?.model,
          )
        },
        async cancel() {
          await active?.cancel()
        },
        async close() {
          await active?.close()
          await completion
        },
      }
    },
    async close() {
      closed = true
      await server?.close()
    },
  })
}
