import { useEffect, useState } from "react"
import type { UsageDashboardSummary, UsageRange } from "../../protocol/usage.ts"
import { translate } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"

// A quota popover and a provider editor can be open together. Each owns its
// native-only request independently of the multi-source dashboard and its range.
export function useNativeUsage(apiBase: string, range: UsageRange | undefined) {
  const [result, setResult] = useState<{
    apiBase: string
    range: UsageRange
    summary?: UsageDashboardSummary
    error?: string
  }>()
  useEffect(() => {
    if (range === undefined) return
    let current = true
    void getAppRpcClient(apiBase)
      .request("usage/read", {
        nativeOnly: true,
        range,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      })
      .then(
        ({ usage }) => {
          if (current) setResult({ apiBase, range, summary: usage })
        },
        (error: unknown) => {
          if (current)
            setResult({
              apiBase,
              range,
              error:
                error instanceof Error
                  ? error.message
                  : translate(
                      "Usage could not be refreshed. Try again in a moment.",
                    ),
            })
        },
      )
    return () => {
      current = false
    }
  }, [apiBase, range])
  return result?.apiBase === apiBase && result.range === range
    ? result
    : undefined
}
