import { useCallback, useEffect, useRef, useState } from "react"
import type { DesktopUpdateState } from "../../protocol/desktop-update.ts"
import { translate } from "../i18n/use-translation.ts"

export type UpdateAction = "getState" | "check" | "build" | "install"
export type UpdateTransportError = Readonly<{
  message: string
  retry: UpdateAction
}>

export function useAppUpdate() {
  const bridge = window.yakitoriDesktop?.updates
  const [state, setState] = useState<DesktopUpdateState>()
  const [error, setError] = useState<UpdateTransportError>()
  const [pending, setPending] = useState<UpdateAction>()
  const [localCheckedAt, setLocalCheckedAt] = useState<string>()
  const revision = useRef(0)
  const latestState = useRef<DesktopUpdateState>(undefined)

  useEffect(() => {
    if (!bridge) return
    let active = true
    const unsubscribe = bridge.onState((next) => {
      revision.current += 1
      latestState.current = next
      setState(next)
      setError(undefined)
      if (next.phase !== "idle") setLocalCheckedAt(undefined)
    })
    const requestedRevision = revision.current
    void bridge.getState().then(
      (next) => {
        if (active && revision.current === requestedRevision) {
          latestState.current = next
          setState(next)
        }
      },
      (failure: unknown) => {
        if (active && revision.current === requestedRevision)
          setError({
            message:
              failure instanceof Error
                ? failure.message
                : translate("Could not load update status."),
            retry: "getState",
          })
      },
    )
    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge])

  const run = useCallback(
    async (action: UpdateAction) => {
      if (!bridge) return
      const requestedRevision = revision.current
      setPending(action)
      try {
        const next = await bridge[action]()
        if (
          action === "check" &&
          latestState.current?.phase === "idle" &&
          latestState.current.checkedAt === undefined
        ) {
          setLocalCheckedAt(new Date().toISOString())
        }
        if (revision.current === requestedRevision) {
          setError(undefined)
          if (action === "getState" && next) {
            latestState.current = next
            setState(next)
          }
        }
      } catch (failure) {
        // Bridge rejections are transport failures; updater failures arrive as state.
        if (revision.current === requestedRevision)
          setError({
            message:
              failure instanceof Error
                ? failure.message
                : translate("Could not complete the update request."),
            retry: action,
          })
      } finally {
        setPending(undefined)
      }
    },
    [bridge],
  )

  const checkedAt =
    state?.phase === "idle" ? (state.checkedAt ?? localCheckedAt) : undefined

  return { bridge, state, error, pending, checkedAt, run } as const
}
