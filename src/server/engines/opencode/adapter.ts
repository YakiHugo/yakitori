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
import type { OpenDirectComputer, DirectComputer } from "../direct-computer.ts"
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

export function createOpenCodeEngine(
  id: string,
  launch: Launch,
  openComputer?: OpenDirectComputer,
) {
  let server: OpenCodeServer | undefined
  let starting: Promise<OpenCodeServer> | undefined
  let closed = false
  // A private process can outlive shutdown if its binding is still opening.
  const privateServers = new Set<OpenCodeServer>()
  async function closeServer(instance: OpenCodeServer) {
    await instance.close()
    privateServers.delete(instance)
  }

  async function open(computer?: DirectComputer) {
    const command = await launch()
    if (closed) throw new Error("OpenCode is closed.")
    // OpenCode's MCP registry is process/workspace scoped. A shared daemon
    // would route calls from unrelated sessions to the same desktop owner.
    let env = command.env
    if (computer) {
      const content = env?.OPENCODE_CONFIG_CONTENT
      const config = content ? row(JSON.parse(content)) : {}
      const mcp = config.mcp === undefined ? {} : row(config.mcp)
      if ("yakitori_computer" in mcp)
        throw new Error("OpenCode already configures yakitori_computer.")
      const bridge = computer.config
      env = {
        ...env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          ...config,
          mcp: {
            ...mcp,
            yakitori_computer: {
              type: "local",
              command: [bridge.command, ...bridge.args],
              environment: bridge.env,
              enabled: true,
              // Match the host MCP request budget, including approval time.
              timeout: 60_000,
            },
          },
        }),
      }
    }
    const instance = new OpenCodeServer({ ...command, ...(env && { env }) })
    if (computer) privateServers.add(instance)
    else server = instance
    try {
      await instance.ready
      return instance
    } catch (error) {
      await closeServer(instance)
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
  return directEngine(
    id,
    "opencode-http",
    {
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
            .filter(
              (session) => !session.parentID && !row(session.time).archived,
            )
            .map((session) => ({
              engineSessionId: required(session.id),
              cwd: required(session.directory),
              ...(typeof session.title === "string" && {
                title: session.title,
              }),
              updatedAt: new Date(
                Number(row(session.time).updated),
              ).toISOString(),
            })),
        }
      },
      async open(
        { cwd, engineSessionId, recordIntent },
        attach,
        computer,
      ): Promise<DirectConnection> {
        const instance = computer ? await open(computer) : await connect()
        try {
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
              try {
                await active?.close()
                await completion
              } finally {
                if (computer) await closeServer(instance)
              }
            },
          }
        } catch (error) {
          if (computer) await closeServer(instance)
          throw error
        }
      },
      async close() {
        closed = true
        await Promise.all([
          server?.close(),
          ...Array.from(privateServers, closeServer),
        ])
      },
    },
    openComputer,
  )
}
