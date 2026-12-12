import type { ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { ExternalLink, MessageCircleQuestion } from "lucide-react"
import { useEffect, useId, useRef, useState } from "react"
import type { PendingElicitation } from "../../protocol/interactions.ts"
import { translate, useTranslation } from "../i18n/use-translation.ts"
import { openUrlTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useConversationScope } from "./conversation-scope.tsx"
import {
  QuestionChoices,
  QuestionOption,
  type QuestionAnswer,
  useQuestionRecords,
} from "./question-choices.tsx"
import {
  elicitationQuestion,
  type ElicitationField,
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
    const client = getAppRpcClient(apiBase)
    let revision = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      clearTimeout(timer)
      const read = ++revision
      try {
        const response = await client.request("session/elicitation/list", {
          sessionId,
        })
        if (read !== revision) return
        const pending = response.requests.filter(
          (request) => !answered.current.has(request.requestId),
        )
        setRequests(pending)
        setError(undefined)
      } catch (error) {
        if (read !== revision) return
        setError(
          error instanceof Error
            ? error.message
            : translate("Could not load input requests."),
        )
        timer = setTimeout(() => void refresh(), 2_000)
      }
    }
    const unsubscribe = client.subscribeToElicitationChanges((changed) => {
      if (changed === undefined || changed === sessionId) void refresh()
    })
    void refresh()
    return () => {
      revision++
      unsubscribe()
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

  const answer = async (result: ElicitResult, onSuccess?: () => void) => {
    setBusy(true)
    setError(undefined)
    try {
      await getAppRpcClient(apiBase).request("session/elicitation/answer", {
        sessionId,
        requestId: request.requestId,
        result,
      })
      onSuccess?.()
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
  const question =
    request.turn && schema?.fields && elicitationQuestion(schema.fields)

  const form =
    question && request.turn && schema?.fields ? (
      <ChoiceQuestion
        sessionId={sessionId}
        turnId={request.turn.id}
        requestId={request.requestId}
        message={params.message}
        question={question}
        fields={schema.fields}
        busy={busy}
        error={error}
        answer={answer}
      />
    ) : (
      <form
        className="flex min-w-0 flex-col gap-3"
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
                      {(field.maxItems === undefined || field.maxItems > 1) && (
                        <span className="ml-2 text-caption font-normal text-muted-foreground">
                          {t("Select all that apply")}
                        </span>
                      )}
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
                      className="question-options min-w-0"
                      disabled={busy}
                    >
                      {field.choices.map((choice) => (
                        <QuestionOption
                          key={choice.value}
                          type="checkbox"
                          choice={choice}
                          checked={
                            Array.isArray(value) && value.includes(choice.value)
                          }
                          onChange={(checked) => {
                            const selected = Array.isArray(value) ? value : []
                            update(
                              field.name,
                              field.choices
                                ?.filter((entry) =>
                                  entry.value === choice.value
                                    ? checked
                                    : selected.includes(entry.value),
                                )
                                .map((entry) => entry.value) ?? [],
                            )
                          }}
                        />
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
        <div className="interaction-actions">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mr-auto text-muted-foreground"
            disabled={busy}
            onClick={() => void answer({ action: "cancel" })}
          >
            {t("Cancel")}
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
            type="submit"
            size="sm"
            disabled={
              busy ||
              (params.mode === "url" ? !validUrl : schema?.fields === undefined)
            }
          >
            {params.mode === "url" ? t("Done") : t("Submit")}
          </Button>
        </div>
      </form>
    )
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="interaction-block"
      aria-busy={busy}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="flex min-w-0 items-start gap-2 font-medium">
          <MessageCircleQuestion
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400"
          />
          <span className="whitespace-pre-wrap">{params.message}</span>
        </h3>
        <div className="flex flex-wrap items-center gap-1 text-caption text-muted-foreground">
          <span id={`${id}-title`}>
            {request.serverName} {t("needs your input")}
          </span>
          {request.turn && (
            <>
              <span aria-hidden="true">·</span>
              <span>
                {request.turn.background
                  ? t("Background activity")
                  : t("Current turn")}
              </span>
            </>
          )}
        </div>
      </div>
      {form}
    </section>
  )
}

function ChoiceQuestion({
  sessionId,
  turnId,
  requestId,
  message,
  question,
  fields,
  busy,
  error,
  answer,
}: Readonly<{
  sessionId: string
  turnId: string
  requestId: string
  message: string
  question: NonNullable<ReturnType<typeof elicitationQuestion>>
  fields: readonly ElicitationField[]
  busy: boolean
  error: string | undefined
  answer(result: ElicitResult, onSuccess: () => void): Promise<void>
}>) {
  const { t } = useTranslation()
  const { threadId } = useConversationScope()
  const { choice, choices, custom } = question
  const [selected, select] = useThreadScopeState<QuestionAnswer | undefined>(
    threadId,
    JSON.stringify(["question", sessionId, requestId]),
    typeof choice.defaultValue === "string" &&
      choices.some(({ value }) => value === choice.defaultValue)
      ? { kind: "choice", value: choice.defaultValue }
      : undefined,
  )
  const [, record] = useQuestionRecords(threadId, sessionId)
  const [validation, setValidation] = useState<string>()
  const submit = (result: ElicitResult, reply?: string) => {
    if (busy) return
    void answer(result, () => {
      select(undefined)
      record((current) => {
        const replies = current.get(turnId) ?? []
        if (replies.some(({ id }) => id === requestId)) return current
        return new Map(current).set(turnId, [
          ...replies,
          {
            id: requestId,
            question: message,
            ...(reply !== undefined && { answer: reply }),
          },
        ])
      })
    })
  }
  const blank =
    !selected || (selected.kind === "custom" && !selected.value.trim())
  return (
    <form
      className="grid min-w-0 gap-3"
      noValidate
      onKeyDown={(event) => {
        if (event.key === "Enter" && event.nativeEvent.isComposing)
          event.preventDefault()
      }}
      onSubmit={(event) => {
        event.preventDefault()
        if (!selected || blank) return
        const field = selected.kind === "custom" ? custom : choice
        if (!field) return
        const result = readElicitationValues(fields, {
          [field.name]: selected.value,
        })
        const issue = Object.values(result.errors)[0]
        setValidation(issue)
        if (issue) return
        const reply =
          selected.kind === "custom"
            ? selected.value
            : choices.find(({ value }) => value === selected.value)?.label
        submit({ action: "accept", content: result.content }, reply)
      }}
    >
      {choice.label !== choice.name &&
        choice.name !== "optionId" &&
        choice.label !== message && (
          <p className="text-detail">{choice.label}</p>
        )}
      <QuestionChoices
        label={message}
        choices={choices}
        allowCustom={!!custom}
        answer={selected}
        disabled={busy}
        onChange={(value) => {
          setValidation(undefined)
          select(value)
        }}
      />
      {(error || validation) && (
        <p role="alert" className="text-detail text-destructive">
          {error ?? validation}
        </p>
      )}
      <div className="interaction-actions">
        <Button
          type="button"
          variant="ghost"
          className="mr-auto text-muted-foreground"
          size="sm"
          disabled={busy}
          onClick={() => submit({ action: "decline" })}
        >
          {t("Skip questions")}
        </Button>
        <Button type="submit" size="sm" disabled={busy || blank}>
          {t("Send answers")}
        </Button>
      </div>
    </form>
  )
}
