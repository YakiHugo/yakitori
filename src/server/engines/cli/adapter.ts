import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { directEngine, type Launch } from "../direct.ts"
import type { OpenDirectComputer } from "../direct-computer.ts"
import { claudeSession, initializeClaude } from "./claude.ts"
import { initializePi, piSession } from "./pi.ts"
import { CliPipe } from "./pipe.ts"

export function createCliEngine(
  id: string,
  protocol: "claude-stream-json" | "pi-rpc",
  launch: Launch,
  openComputer?: OpenDirectComputer,
) {
  const claude = protocol === "claude-stream-json"
  const pipes = new Set<CliPipe>()
  let closed = false

  async function start(cwd: string | undefined, args: string[]) {
    const command = await launch(cwd)
    if (closed) throw new Error("Engine is closed.")
    const pipe = new CliPipe(
      { ...command, args: [...(command.args ?? []), ...args] },
      claude,
    )
    pipes.add(pipe)
    return pipe
  }

  async function release(pipe: CliPipe) {
    await pipe.close()
    pipes.delete(pipe)
  }

  return directEngine(
    id,
    protocol,
    {
      async catalog(cwd) {
        const sessionId = randomUUID()
        const pipe = await start(
          cwd,
          claude
            ? ["--no-session-persistence"]
            : ["--no-session", "--session-id", sessionId],
        )
        try {
          if (claude) return await initializeClaude(pipe)
          const info = await initializePi(pipe)
          if (info.sessionId !== sessionId)
            throw new Error("Pi does not support explicit session IDs.")
          return { controls: info.controls }
        } finally {
          await release(pipe)
        }
      },
      async open({ cwd, engineSessionId, recordIntent }, _attach, computer) {
        const sessionId = engineSessionId ?? randomUUID()
        const args = engineSessionId
          ? [claude ? "--resume" : "--session", engineSessionId]
          : ["--session-id", sessionId]
        let directory: string | undefined
        let pipe: CliPipe | undefined
        const close = async () => {
          try {
            if (pipe) await release(pipe)
          } finally {
            if (directory) await rm(directory, { recursive: true, force: true })
          }
        }
        try {
          if (computer) {
            if (claude) {
              args.push(
                "--mcp-config",
                JSON.stringify({
                  mcpServers: { yakitori_computer: computer.config },
                }),
              )
            } else {
              // Pi registers ephemeral MCP servers via an explicit extension.
              // Keep it for /reload; never modify the user's or project's mcp.json.
              directory = await mkdtemp(join(tmpdir(), "yakitori-pi-"))
              const extension = join(directory, "computer.mjs")
              const config = JSON.stringify({
                ...computer.config,
                exposure: "direct",
              })
              await writeFile(
                extension,
                `export default function (pi) {
  pi.registerMcpServer("yakitori_computer", ${config})
}\n`,
                { mode: 0o600 },
              )
              args.push("--extension", extension)
            }
          }
          recordIntent?.()
          pipe = await start(cwd, args)
          const session = claude
            ? claudeSession(
                pipe,
                sessionId,
                (await initializeClaude(pipe)).controls,
              )
            : piSession(pipe, await initializePi(pipe))
          if (session.engineSessionId !== sessionId)
            throw new Error("CLI returned an unexpected session.")
          return { ...session, close }
        } catch (error) {
          await close()
          throw error
        }
      },
      async close() {
        closed = true
        await Promise.all([...pipes].map(release))
      },
    },
    openComputer,
  )
}
