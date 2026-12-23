import { randomUUID } from "node:crypto"
import { directEngine, type Launch } from "../direct.ts"
import { claudeSession, initializeClaude } from "./claude.ts"
import { initializePi, piSession } from "./pi.ts"
import { CliPipe } from "./pipe.ts"

export function createCliEngine(
  id: string,
  protocol: "claude-stream-json" | "pi-rpc",
  launch: Launch,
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

  return directEngine(id, protocol, {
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
    async open({ cwd, engineSessionId, recordIntent }) {
      const sessionId = engineSessionId ?? randomUUID()
      const args = engineSessionId
        ? [claude ? "--resume" : "--session", engineSessionId]
        : ["--session-id", sessionId]
      recordIntent?.()
      const pipe = await start(cwd, args)
      try {
        const session = claude
          ? claudeSession(
              pipe,
              sessionId,
              (await initializeClaude(pipe)).controls,
            )
          : piSession(pipe, await initializePi(pipe))
        if (session.engineSessionId !== sessionId)
          throw new Error("CLI returned an unexpected session.")
        return { ...session, close: () => release(pipe) }
      } catch (error) {
        await release(pipe)
        throw error
      }
    },
    async close() {
      closed = true
      await Promise.all([...pipes].map(release))
    },
  })
}
