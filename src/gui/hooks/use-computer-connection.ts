import { useEffect, useMemo } from "react"
import { createStore, useStore } from "zustand"
import type { ComputerUseStatus } from "../../protocol/connections.ts"
import { type AppRpcClient, getAppRpcClient } from "../lib/rpc-client.ts"

type ComputerMethod =
  | "computer/status"
  | "computer/connect"
  | "computer/takeover"

function createConnection(client: AppRpcClient) {
  const state = createStore<{
    status?: ComputerUseStatus
    operation?: ComputerMethod | undefined
    error?: string | undefined
  }>(() => ({}))
  let generation = 0
  let watchers = 0
  let unwatch: (() => void) | undefined

  async function run(method: ComputerMethod) {
    const pending = state.getState().operation
    // A refresh can never interrupt a connection change. Takeover can
    // preempt even the first status probe, before we know who owns input.
    if (pending && pending !== "computer/status") return
    const request = ++generation
    state.setState({ operation: method, error: undefined })
    try {
      const status = await client.request(method, {})
      if (request === generation)
        state.setState({ status, operation: undefined })
    } catch (cause) {
      if (request !== generation) return
      let { status } = state.getState()
      // Keep takeover available, but never claim an unverified grant.
      if (method === "computer/status" && status?.permissions) {
        const { permissions: _, ...unverified } = status
        status = unverified
      }
      state.setState({
        ...(status && { status }),
        operation: undefined,
        error: cause instanceof Error ? cause.message : String(cause),
      })
    }
  }

  function subscribe() {
    const unsubscribe = client.subscribeToComputerStatusChanges((status) => {
      if (state.getState().operation === "computer/status") {
        generation++
        state.setState({ status, operation: undefined, error: undefined })
      } else {
        state.setState({ status, error: undefined })
      }
    })
    const refresh = () => void run("computer/status")
    refresh()
    window.addEventListener("focus", refresh)
    return () => {
      window.removeEventListener("focus", refresh)
      unsubscribe()
    }
  }
  function watch() {
    if (++watchers === 1) unwatch = subscribe()
    return () => {
      if (--watchers === 0) {
        unwatch?.()
        unwatch = undefined
      }
    }
  }
  return { state, watch, run }
}

// Opening Settings covers the computer tab. Keep outstanding operations
// (especially input release) attached to the RPC client across that switch.
const connections = new WeakMap<
  AppRpcClient,
  ReturnType<typeof createConnection>
>()

export function useComputerConnection(apiBase: string, active = true) {
  const connection = useMemo(() => {
    const client = getAppRpcClient(apiBase)
    let entry = connections.get(client)
    if (!entry) {
      entry = createConnection(client)
      connections.set(client, entry)
    }
    return entry
  }, [apiBase])
  const { status, operation, error } = useStore(connection.state)
  useEffect(() => {
    if (active) return connection.watch()
  }, [active, connection])
  const disconnecting = operation === "computer/takeover"
  const canDisconnect = Boolean(
    status?.connected ||
      status?.inputOwner ||
      (!status && operation === "computer/status") ||
      disconnecting,
  )
  return {
    status,
    operation,
    error,
    canDisconnect,
    disconnecting,
    connected: Boolean(status?.connected && !disconnecting),
    refresh: () => void connection.run("computer/status"),
    toggle: () =>
      void connection.run(
        canDisconnect ? "computer/takeover" : "computer/connect",
      ),
  }
}
