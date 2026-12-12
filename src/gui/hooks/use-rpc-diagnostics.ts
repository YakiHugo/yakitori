import { useEffect, useRef, useState } from "react"
import type { ApiServerDiagnostics } from "../../protocol/application.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"

export function useRpcDiagnostics(apiBase: string) {
  const [snapshot, setSnapshot] = useState<ApiServerDiagnostics>()
  const [failed, setFailed] = useState(false)
  const [paused, setPaused] = useState(false)
  const refresh = useRef<() => void>(() => {})
  const pending = useRef<Promise<ApiServerDiagnostics> | undefined>(undefined)
  useEffect(() => {
    if (paused) return
    let disposed = false
    let reading = false
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      clearTimeout(timer)
      if (reading || document.hidden) return
      reading = true
      // Poll at the resolution of the history, only after the last read settles.
      let delay = 5000
      try {
        // A quick pause/resume may outlive the effect that started this read.
        pending.current ??= getAppRpcClient(apiBase)
          .request("server/diagnostics", {})
          .finally(() => {
            pending.current = undefined
          })
        const next = await pending.current
        if (disposed) return
        if (!next.rpc?.history || !(next.rpc.bucketMs > 0)) {
          setFailed(true)
          return
        }
        delay = next.rpc.bucketMs
        setSnapshot(next)
        setFailed(false)
      } catch {
        if (!disposed) setFailed(true)
      } finally {
        reading = false
        if (!disposed && !document.hidden) timer = setTimeout(read, delay)
      }
    }
    refresh.current = read
    void read()
    document.addEventListener("visibilitychange", read)
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", read)
    }
  }, [apiBase, paused])
  return { snapshot, failed, paused, setPaused, retry: () => refresh.current() }
}
