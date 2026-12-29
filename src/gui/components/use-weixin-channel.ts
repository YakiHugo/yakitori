import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type {
  WeixinCapabilityMode,
  WeixinChannelState,
} from "../../protocol/weixin.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"

export function useWeixinChannel(apiBase: string) {
  const [state, setState] = useState<WeixinChannelState>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const mounted = useRef(false)
  const client = useMemo(() => getAppRpcClient(apiBase), [apiBase])

  const refresh = useCallback(async () => {
    try {
      const next = await client.request("weixin/read", {})
      if (!mounted.current) return
      setState(next)
      setError(undefined)
    } catch {
      if (mounted.current) {
        setError("Could not load WeChat channel status.")
      }
    }
  }, [client])

  useEffect(() => {
    mounted.current = true
    void refresh()
    const unsubscribe = client.subscribeToWeixinChanges(() => {
      void refresh()
    })
    return () => {
      mounted.current = false
      unsubscribe()
    }
  }, [client, refresh])

  const runAction = useCallback(
    async (
      action: () => Promise<WeixinChannelState>,
      fallbackMessage: string,
    ) => {
      setPending(true)
      setError(undefined)
      try {
        const next = await action()
        if (mounted.current) setState(next)
      } catch (cause) {
        if (mounted.current) {
          setError(cause instanceof Error ? cause.message : fallbackMessage)
        }
      } finally {
        if (mounted.current) setPending(false)
      }
    },
    [],
  )

  return {
    state,
    pending,
    error,
    refresh,
    loginStart: (verifyPin?: boolean) =>
      runAction(
        () =>
          client.request(
            "weixin/loginStart",
            verifyPin ? { verifyPin: true } : {},
          ),
        "Could not start WeChat QR login.",
      ),
    loginSubmitPin: (attemptId: string, pin: string) =>
      runAction(
        () => client.request("weixin/loginSubmitPin", { attemptId, pin }),
        "Could not submit WeChat PIN.",
      ),
    loginCancel: (attemptId: string) =>
      runAction(
        () => client.request("weixin/loginCancel", { attemptId }),
        "Could not cancel WeChat login.",
      ),
    updateSettings: (patch: {
      enabled?: boolean
      capabilityMode?: WeixinCapabilityMode
    }) =>
      runAction(
        () => client.request("weixin/updateSettings", patch),
        "Could not update WeChat settings.",
      ),
    disconnect: () =>
      runAction(
        () => client.request("weixin/disconnect", {}),
        "Could not disconnect WeChat.",
      ),
  }
}
