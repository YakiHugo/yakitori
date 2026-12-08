import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { ExternalLink } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type { PendingElicitation } from "../../protocol/interactions.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  type ElicitationValue,
  parseElicitationSchema,
  readElicitationValues,
} from "./elicitation-schema.ts"
import { Button } from "./ui/button.tsx"
import { Field, FieldGroup, FieldLabel, Input } from "./ui/field.tsx"
import { Select } from "./ui/select.tsx"

export function SessionElicitation({
  sessionId: requestedSessionId,
  apiBase: requestedApiBase,
}: Readonly<{ sessionId?: string; apiBase?: string }>) {
  const apiBase = useSessionStore((state) => requestedApiBase ?? state.apiBase)
  const sessionId = useSessionStore(
    (state) => requestedSessionId ?? state.selectedSession?.id,
  )
  return sessionId === undefined ? null : (
    <SessionRequests
      key={`${apiBase}:${sessionId}`}
      apiBase={apiBase}
      sessionId={sessionId}
    />
  )
}

function SessionRequests({
  apiBase,
  sessionId,
}: Readonly<{ apiBase: string; sessionId: string }>) {
  const { t } = useTranslation()
  const [requests, setRequests] = useState<readonly PendingElicitation[]>([])
  const [error, setError] = useState<string>()
  // Prevent a list response already in flight from restoring an answered card.
  const answered = useRef(new Set<string>())
  useEffect(() => {
    let current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      let delay = 2_000
      try {
        const response = await getAppRpcClient(apiBase).request(
          "session/elicitation/list",
          { sessionId },
        )
        if (!current) return
        const pending = response.requests.filter(
          (request) => !answered.current.has(request.requestId),
        )
        setRequests(pending)
        setError(undefined)
        if (pending.length) delay = 1_000
      } catch (error) {
        if (current)
          setError(
            error instanceof Error
              ? error.message
              : translate("Could not load input requests."),
          )
      } finally {
        if (current) timer = setTimeout(() => void refresh(), delay)
      }
    }
    void refresh()
    return () => {
      current = false
      clearTimeout(timer)
    }
  }, [apiBase, sessionId])

  if (!requests.length && error === undefined) return null
  return (
    <section
      aria-label={t("Requests for input")}
      className="flex flex-col gap-3"
    >
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {requests.map((request) => (
        <ElicitationCard
          key={request.requestId}
          request={request}
          apiBase={apiBase}
          sessionId={sessionId}
          onAnswered={() => {
            answered.current.add(request.requestId)
            setRequests((current) =>
              current.filter((entry) => entry.requestId !== request.requestId),
            )
          }}
        />
      ))}
    </section>
  )
}

function ElicitationCard({
  request,
  apiBase,
  sessionId,
  onAnswered,
}: Readonly<{
  request: PendingElicitation
  apiBase: string
  sessionId: string
  onAnswered: () => void
}>) {
  const { t } = useTranslation()
  const id = useId()
  const { params } = request
  const [schema] = useState(() =>
    params.mode === "url"
      ? undefined
      : parseElicitationSchema(params.requestedSchema),
  )
  const [values, setValues] = useState<
    Record<string, ElicitationValue | undefined>
  >(() =>
    Object.fromEntries(
      (schema?.fields ?? []).map((field) => [field.name, field.defaultValue]),
    ),
  )
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const answer = async (result: ElicitResult) => {
    setBusy(true)
    setError(undefined)
    try {
      await getAppRpcClient(apiBase).request("session/elicitation/answer", {
        sessionId,
        requestId: request.requestId,
        result,
      })
      if (mounted.current) onAnswered()
    } catch (error) {
      if (mounted.current)
        setError(
          error instanceof Error
            ? error.message
            : t("Could not send your response."),
        )
    } finally {
      if (mounted.current) setBusy(false)
    }
  }
  const validUrl =
    params.mode === "url" &&
    /^https?:\/\//i.test(params.url) &&
    URL.canParse(params.url)
  const update = (name: string, value: ElicitationValue | undefined) =>
    setValues((current) => ({ ...current, [name]: value }))

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="rounded-lg border bg-card p-4 text-card-foreground"
      aria-busy={busy}
    >
      <h3 id={`${id}-title`} className="text-sm font-medium">
        {request.serverName} {t("needs your input")}
      </h3>
      {request.turn && (
        <p className="text-xs text-muted-foreground">
          {request.turn.background
            ? t("Background activity")
            : t("Current turn")}
        </p>
      )}
      <p className="mt-2 whitespace-pre-wrap text-sm">{params.message}</p>
      <form
        className="mt-4 flex flex-col gap-4"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          if (busy) return
          if (params.mode === "url") {
            if (validUrl) void answer({ action: "accept" })
          } else if (schema?.fields) {
            const result = readElicitationValues(schema.fields, values)
            setFieldErrors(result.errors)
            if (!Object.keys(result.errors).length)
              void answer({ action: "accept", content: result.content })
          }
        }}
      >
        {params.mode === "url" ? (
          validUrl ? (
            <div className="flex flex-col items-start gap-2">
              <p className="text-xs text-muted-foreground">
                {t("Complete the request in your browser, then select Done.")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={async () => {
                  setError(undefined)
                  try {
                    await openUrlTarget({ kind: "url", url: params.url })
                  } catch (error) {
                    if (mounted.current)
                      setError(
                        error instanceof Error
                          ? error.message
                          : t("Could not open your browser."),
                      )
                  }
                }}
              >
                <ExternalLink data-icon="inline-start" />
                {t("Open")} {new URL(params.url).hostname}
              </Button>
            </div>
          ) : (
            <p role="alert" className="text-sm text-destructive">
              {t(
                "This request has an unsupported URL. You can decline or cancel it.",
              )}
            </p>
          )
        ) : schema?.error ? (
          <p role="alert" className="text-sm text-destructive">
            {schema.error}
          </p>
        ) : (
          <FieldGroup>
            {schema?.fields?.map((field, index) => {
              const fieldId = `${id}-${index}`
              const value = values[field.name]
              const invalid = Object.hasOwn(fieldErrors, field.name)
              const describedBy =
                [
                  field.description ? `${fieldId}-description` : "",
                  invalid ? `${fieldId}-error` : "",
                ]
                  .filter(Boolean)
                  .join(" ") || undefined
              return (
                <Field
                  key={field.name}
                  data-invalid={invalid}
                  data-disabled={busy}
                >
                  {field.type === "array" && field.choices ? (
                    <span
                      id={`${fieldId}-label`}
                      className="text-sm font-medium leading-5"
                    >
                      {field.label}
                      {field.required ? ` ${t("(required)")}` : ""}
                    </span>
                  ) : (
                    <FieldLabel htmlFor={fieldId}>
                      {field.label}
                      {field.required ? ` ${t("(required)")}` : ""}
                    </FieldLabel>
                  )}
                  {field.type === "array" && field.choices ? (
                    <fieldset
                      aria-labelledby={`${fieldId}-label`}
                      aria-invalid={invalid}
                      aria-describedby={describedBy}
                      className="flex flex-wrap gap-2"
                    >
                      {field.choices.map((choice) => (
                        <label
                          key={choice.value}
                          className="flex cursor-pointer items-center gap-2 rounded-md border border-input px-3 py-2 text-sm has-checked:bg-accent has-disabled:opacity-50"
                        >
                          <input
                            type="checkbox"
                            className="accent-foreground"
                            disabled={busy}
                            checked={
                              Array.isArray(value) &&
                              value.includes(choice.value)
                            }
                            onChange={(event) => {
                              const selected = Array.isArray(value) ? value : []
                              update(
                                field.name,
                                field.choices
                                  ?.filter((entry) =>
                                    entry.value === choice.value
                                      ? event.target.checked
                                      : selected.includes(entry.value),
                                  )
                                  .map((entry) => entry.value) ?? [],
                              )
                            }}
                          />
                          {choice.label}
                        </label>
                      ))}
                    </fieldset>
                  ) : field.type === "boolean" || field.choices ? (
                    <Select
                      id={fieldId}
                      className="w-full"
                      disabled={busy}
                      required={field.required}
                      aria-invalid={invalid}
                      aria-describedby={describedBy}
                      value={
                        value === undefined
                          ? ""
                          : field.type === "boolean"
                            ? String(value)
                            : String(
                                field.choices?.findIndex(
                                  (choice) => choice.value === value,
                                ),
                              )
                      }
                      onValueChange={(next) =>
                        update(
                          field.name,
                          next === ""
                            ? undefined
                            : field.type === "boolean"
                              ? next === "true"
                              : field.choices?.[Number(next)]?.value,
                        )
                      }
                      options={[
                        { value: "", label: t("Choose…") },
                        ...(field.type === "boolean"
                          ? [
                              { value: "true", label: t("Yes") },
                              { value: "false", label: t("No") },
                            ]
                          : (field.choices?.map((choice, index) => ({
                              value: String(index),
                              label: choice.label,
                            })) ?? [])),
                      ]}
                    />
                  ) : (
                    <Input
                      id={fieldId}
                      type={
                        field.type === "number" || field.type === "integer"
                          ? "number"
                          : field.format === "email"
                            ? "email"
                            : field.format === "date"
                              ? "date"
                              : "text"
                      }
                      step={field.type === "integer" ? 1 : "any"}
                      min={field.minimum}
                      max={field.maximum}
                      minLength={field.minLength}
                      maxLength={field.maxLength}
                      required={field.required}
                      disabled={busy}
                      aria-invalid={invalid}
                      aria-describedby={describedBy}
                      value={typeof value === "string" ? value : ""}
                      onChange={(event) =>
                        update(field.name, event.target.value)
                      }
                    />
                  )}
                  {field.description ? (
                    <p
                      id={`${fieldId}-description`}
                      className="text-xs text-muted-foreground"
                    >
                      {field.description}
                    </p>
                  ) : null}
                  {invalid ? (
                    <p
                      id={`${fieldId}-error`}
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {fieldErrors[field.name]}
                    </p>
                  ) : null}
                </Field>
              )
            })}
          </FieldGroup>
        )}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            size="sm"
            disabled={
              busy ||
              (params.mode === "url" ? !validUrl : schema?.fields === undefined)
            }
          >
            {params.mode === "url" ? t("Done") : t("Submit")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void answer({ action: "decline" })}
          >
            {t("Decline")}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => void answer({ action: "cancel" })}
          >
            {t("Cancel")}
          </Button>
        </div>
      </form>
    </section>
  )
}
