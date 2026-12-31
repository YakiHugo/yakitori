import { useEffect, useState } from "react"
import type { AgentSummary } from "../../protocol/agents.ts"
import { translate } from "../i18n/use-translation.ts"
import { executionEntries } from "../../shared/execution-view.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"

const emptyAgents: readonly AgentSummary[] = []

export function useSessionAgents(
  apiBase: string,
  sessionId: string | undefined,
  enabled: boolean,
) {
  const [revision, setRevision] = useState(0)
  const [result, setResult] = useState<{
    owner: string
    agents: readonly AgentSummary[]
    loading: boolean
    error?: string
  }>()
  const owner = `${apiBase}:${sessionId}`
  const collaborationCount = useSessionStore((state) =>
    state.selection.sessionId === sessionId
      ? executionEntries(state.execution).filter(
          (entry) =>
            entry.kind === "tool" &&
            entry.execution.type === "collaboration_tool_call" &&
            entry.state !== "requested",
        ).length
      : 0,
  )
  // Tool completion also refreshes the graph: a spawn can register its child
  // after the initial running-session notification has already been emitted.
  // biome-ignore lint/correctness/useExhaustiveDependencies: revision and collaborationCount invalidate the server snapshot.
  useEffect(() => {
    if (!sessionId || !enabled) return
    const client = getAppRpcClient(apiBase)
    let disposed = false
    let generation = 0
    const refresh = () => {
      const request = ++generation
      setResult((previous) => ({
        owner,
        agents: previous?.owner === owner ? previous.agents : emptyAgents,
        loading: true,
      }))
      void client.request("agent/list", { sessionId }).then(
        ({ agents }) => {
          if (!disposed && request === generation)
            setResult({ owner, agents, loading: false })
        },
        (error: unknown) => {
          if (!disposed && request === generation)
            setResult((previous) => ({
              owner,
              agents: previous?.owner === owner ? previous.agents : emptyAgents,
              loading: false,
              error:
                error instanceof Error
                  ? error.message
                  : translate("Could not load subagents."),
            }))
        },
      )
    }
    refresh()
    const stopActivity = client.subscribeToSessionActivity(refresh)
    const stopSidebar = client.subscribeToSidebarChanges(refresh)
    window.addEventListener("focus", refresh)
    return () => {
      disposed = true
      stopActivity()
      stopSidebar()
      window.removeEventListener("focus", refresh)
    }
  }, [apiBase, sessionId, owner, enabled, revision, collaborationCount])
  const current = result?.owner === owner ? result : undefined
  return {
    agents: current?.agents ?? emptyAgents,
    loading: current?.loading ?? (enabled && sessionId !== undefined),
    error: current?.error,
    refresh: () => setRevision((value) => value + 1),
  }
}

export function agentStatus(status: AgentSummary["status"]) {
  if (typeof status !== "object") return status
  return "completed" in status ? "completed" : "failed"
}

export function agentStatusLabel(status: AgentSummary["status"]) {
  if (typeof status === "object" && "completed" in status && status.reason)
    return status.reason === "truncated"
      ? "Completed · truncated"
      : "Completed · refused"
  return (
    {
      pending_init: "Starting",
      running: "Working",
      interrupted: "Interrupted",
      shutdown: "Closed",
      not_found: "Unavailable",
      completed: "Completed",
      failed: "Failed",
    } as const
  )[agentStatus(status)]
}
