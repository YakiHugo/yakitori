import type { AcpEngineOptions } from "./acp/adapter.ts"
import type {
  EngineAdapter,
  EngineEvent,
  EnginePermissionResponse,
} from "./engine.ts"
import {
  answerPermission,
  HostPermissions,
  type HostPermission,
} from "./host-permission.ts"

// Use a private stdio relay per binding. The engine receives no native
// executable, configured MCP servers, history or collaboration tools.
export function directComputerOpener(
  open: NonNullable<AcpEngineOptions["openSessionMcp"]>,
) {
  const grants = new HostPermissions()
  return async ({
    appSessionId,
    cwd,
    projectId,
  }: Parameters<EngineAdapter["bind"]>[0]) => {
    const lifetime = new AbortController()
    const group = await open(cwd, projectId, {}, lifetime.signal, undefined, {
      includeConfigured: false,
      includeCollaboration: false,
      computer: { images: true },
    })
    if (!group) return
    const computer = group.computer
    const [server] = group.servers
    if (
      !computer ||
      !server ||
      !("command" in server) ||
      group.servers.length !== 1
    ) {
      await group.close()
      throw new Error("Expected a private computer bridge.")
    }
    const permissions = new Map<string, HostPermission>()
    return {
      config: {
        command: server.command,
        args: server.args,
        env: Object.fromEntries(
          server.env.map(({ name, value }) => [name, value]),
        ),
      },
      get available() {
        return computer.available
      },
      get waiting() {
        return permissions.size > 0
      },
      respond(response: EnginePermissionResponse) {
        return answerPermission(permissions, response)
      },
      begin(
        turnId: string,
        emit: (event: EngineEvent) => void,
        interrupt: (reason?: string) => Promise<void>,
      ) {
        computer.beginTurn({
          turnId,
          sessionId: appSessionId,
          interrupt,
          approve: (subject, signal, approval) =>
            grants.request(
              { turnId, permissions, emit },
              subject,
              signal,
              approval,
            ),
        })
      },
      finish: computer.finishTurn,
      async close() {
        lifetime.abort()
        await group.close()
      },
    }
  }
}

export type OpenDirectComputer = ReturnType<typeof directComputerOpener>
export type DirectComputer = NonNullable<
  Awaited<ReturnType<OpenDirectComputer>>
>
