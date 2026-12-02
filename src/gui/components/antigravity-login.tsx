import { useEffect, useId, useRef, useState } from "react"
import type { EngineLoginState } from "../../protocol/engine.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/field.tsx"

export function AntigravityLogin({
  apiBase,
  engineId,
}: Readonly<{ apiBase: string; engineId: string }>) {
  const { t } = useTranslation()
  const codeFieldId = useId()
  const client = getAppRpcClient(apiBase)
  const [state, setState] = useState<EngineLoginState>()
  const [error, setError] = useState<string>()
  const [code, setCode] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const active = useRef<string | undefined>(undefined)
  useEffect(
    () => () => {
      const loginId = active.current
      active.current = undefined
      if (loginId)
        void client
          .request("engineLogin/cancel", { engineId, loginId })
          .catch(() => {})
    },
    [client, engineId],
  )

  const phase = state?.phase
  useEffect(() => {
    const loginId = active.current
    if (
      !loginId ||
      !phase ||
      ["signed_in", "failed", "cancelled"].includes(phase)
    )
      return
    let current = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await client.request("engineLogin/read", {
          engineId,
          loginId,
        })
        if (!current || active.current !== loginId) return
        setState(next)
        if (next.phase === phase) timer = setTimeout(() => void poll(), 600)
      } catch (cause) {
        if (current && active.current === loginId)
          setState({
            phase: "failed",
            message: cause instanceof Error ? cause.message : String(cause),
          })
      }
    }
    timer = setTimeout(() => void poll(), 600)
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [phase, client, engineId])

  async function start() {
    if (active.current) return
    const loginId = crypto.randomUUID()
    active.current = loginId
    setState({ phase: "starting" })
    setError(undefined)
    try {
      const next = await client.request("engineLogin/start", {
        engineId,
        loginId,
      })
      if (active.current === loginId) setState(next)
    } catch (cause) {
      if (active.current === loginId)
        setState({
          phase: "failed",
          message: cause instanceof Error ? cause.message : String(cause),
        })
    }
  }
  function close() {
    const loginId = active.current
    active.current = undefined
    setState(undefined)
    setCode("")
    setError(undefined)
    setSubmitting(false)
    if (loginId)
      void client
        .request("engineLogin/cancel", { engineId, loginId })
        .catch(() => {})
  }
  async function submit() {
    const loginId = active.current
    if (!loginId || submitting) return
    setSubmitting(true)
    setError(undefined)
    try {
      const next = await client.request("engineLogin/submit", {
        engineId,
        loginId,
        code,
      })
      if (active.current === loginId) {
        setCode("")
        setState(next)
      }
    } catch (cause) {
      if (active.current === loginId)
        setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      if (active.current === loginId) setSubmitting(false)
    }
  }
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => void start()}
      >
        {t("Sign in with Google")}
      </Button>
      {state && (
        <SidebarDialog title={t("Antigravity sign-in")} onClose={close}>
          {state.phase === "waiting" ? (
            <form
              className="grid gap-3 text-sm"
              onSubmit={(event) => {
                event.preventDefault()
                void submit()
              }}
            >
              <Button
                type="button"
                variant="outline"
                onClick={() =>
                  void openUrlTarget({
                    kind: "url",
                    url: state.authorizationUrl,
                  }).catch((cause: unknown) =>
                    setError(
                      cause instanceof Error ? cause.message : String(cause),
                    ),
                  )
                }
              >
                {t("Open Google sign-in")}
              </Button>
              <label htmlFor={codeFieldId} className="grid gap-1.5">
                {t("Code or callback URL from Antigravity")}
                <Input
                  id={codeFieldId}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                />
              </label>
              <Button type="submit" disabled={!code.trim() || submitting}>
                {t("Submit code")}
              </Button>
            </form>
          ) : (
            <p
              role={state.phase === "failed" ? "alert" : "status"}
              className="text-sm"
            >
              {state.phase === "failed"
                ? state.message
                : t(
                    state.phase === "starting"
                      ? "Starting Antigravity sign-in…"
                      : state.phase === "verifying"
                        ? "Verifying Google sign-in…"
                        : state.phase === "signed_in"
                          ? "Antigravity sign-in completed."
                          : "Sign-in cancelled.",
                  )}
            </p>
          )}
          {error && (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {error}
            </p>
          )}
        </SidebarDialog>
      )}
    </>
  )
}
