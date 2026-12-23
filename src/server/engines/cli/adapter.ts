import { randomUUID } from "node:crypto"
import { directEngine, type Launch } from "../direct.ts"
import { claudeSession, initializeClaude } from "./claude.ts"
import { CliPipe } from "./pipe.ts"

export function createCliEngine(
  id: string,
  protocol: "claude-stream-json",
  launch: Launch,
) {
  const pipes = new Set<CliPipe>()
  let closed = false

  async function start(cwd: string | undefined, args: string[]) {
    const command = await launch(cwd)
    if (closed) throw new Error("Engine is closed.")
    const pipe = new CliPipe({
      ...command,
      args: [...(command.args ?? []), ...args],
    })
    pipes.add(pipe)
    return pipe
  }

  async function release(pipe: CliPipe) {
    await pipe.close()
    pipes.delete(pipe)
  }

  return directEngine(id, protocol, {
    async catalog(cwd) {
      const pipe = await start(cwd, ["--no-session-persistence"])
      try {
        return await initializeClaude(pipe)
      } finally {
        await release(pipe)
      }
    },
    async open({ cwd, engineSessionId, recordIntent }) {
      const sessionId = engineSessionId ?? randomUUID()
      const args = engineSessionId
        ? ["--resume", engineSessionId]
        : ["--session-id", sessionId]
      recordIntent?.()
      const pipe = await start(cwd, args)
      try {
        const session = claudeSession(
          pipe,
          sessionId,
          (await initializeClaude(pipe)).controls,
        )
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
