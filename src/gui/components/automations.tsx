import {
  calendarFields,
  previewOccurrence,
} from "../../shared/automation-time.ts"
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock3,
  History,
  Pause,
  Pencil,
  Play,
  Plus,
  RotateCw,
  Search,
  Trash2,
  X,
  Zap,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import type {
  ApiProviderSummary,
  ApiSessionSummary,
} from "../../protocol/application.ts"
import type {
  Automation,
  AutomationCommand,
  AutomationDraft,
  AutomationRun,
  AutomationState,
  AutomationTrigger,
} from "../../protocol/automation.ts"
import { useTranslation, translate } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import "./automations.css"

function timeString(ms: number) {
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  })
}

const frequencies = [
  "Daily",
  "Weekdays",
  "Weekly",
  "Monthly",
  "Once",
  "Interval",
  "Custom cron",
] as const
type Frequency = (typeof frequencies)[number]
const weekdays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const
const statuses = {
  queued: "Queued",
  running: "Running",
  completed: "Finished",
  failed: "Failed",
  skipped: "Skipped",
  interrupted: "Interrupted",
} as const satisfies Record<AutomationRun["status"], string>
const targets = {
  new: "New conversation each time",
  dedicated: "Dedicated conversation",
  existing: "Existing conversation",
} as const

function describe(t: AutomationTrigger) {
  if (t.kind === "event")
    return translate(
      t.outcome === "completed"
        ? "Conversation finished"
        : "Conversation failed",
    )
  if (t.kind === "once") return translate("Once")
  if (t.kind === "interval")
    return translate("Every {0} min", String(t.minutes))
  const fields = calendarFields(t.expression)
  if (!fields) return t.expression
  const { frequency, day, time } = fields
  if (frequency === "Monthly")
    return translate("Monthly on day {0} at {1}", day, time)
  return `${translate(frequency === "Weekly" ? (weekdays[Number(day)] ?? "Weekly") : frequency)} ${time}`
}

function displayNext(p: Automation) {
  if (!p.enabled)
    return translate(
      p.trigger.kind === "once" && p.trigger.at <= Date.now()
        ? "Ended"
        : "Paused",
    )
  return p.nextAt ? timeString(p.nextAt) : translate("Waiting for event")
}

export default function Automations({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const api = useSessionStore((s) => s.apiBase)
  const select = useSessionStore((s) => s.selectSession)
  const client = useMemo(() => getAppRpcClient(api), [api])
  const [state, setState] = useState<AutomationState>()
  const [editing, setEditing] = useState<Automation | "new">()
  const [chosen, setChosen] = useState<string>()
  const [query, setQuery] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<string>()
  const plan = state?.plans.find((p) => p.id === chosen)
  const runs = state?.runs.filter((run) => run.automationId === chosen) ?? []
  useEffect(() => {
    const el = dialog.current
    el?.showModal()
    return () => el?.close()
  }, [])
  useEffect(() => {
    if (busy || editing) return
    let live = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const result = await client.request("automation/list", {})
        if (live) setState(result)
      } catch (e) {
        if (live) setError(String(e))
      }
      if (live && dialog.current?.open) timer = setTimeout(load, 3000)
    }
    void load()
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [client, editing, busy])
  async function refresh() {
    setBusy(true)
    setError("")
    try {
      setState(await client.request("automation/list", {}))
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const change = async (command: AutomationCommand) => {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      const result = await client.request("automation/change", command)
      setState(result)
      if (command.action === "create") {
        setQuery("")
        setChosen(result.plans[0]?.id)
      }
      setEditing(undefined)
      setConfirm(undefined)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  function action(p: Automation, type: "pause" | "resume" | "delete" | "run") {
    void change({ action: type, id: p.id, revision: p.revision })
  }
  const visible = state?.plans.filter((p) =>
    `${p.name} ${p.prompt}`.toLowerCase().includes(query.trim().toLowerCase()),
  )
  const dismiss = () => {
    if (!busy) {
      if (editing) {
        setEditing(undefined)
        setError("")
      } else onClose()
    }
  }
  return createPortal(
    <dialog
      ref={dialog}
      className="automations"
      data-editor={!!editing}
      aria-label={t("Automations")}
      onCancel={(e) => {
        e.preventDefault()
        dismiss()
      }}
    >
      <header>
        <h2>
          {t(
            editing
              ? editing === "new"
                ? "New automation"
                : "Edit automation"
              : "Automations",
          )}
        </h2>
        {!editing && (
          <>
            <button
              className="au-icon"
              type="button"
              disabled={busy}
              aria-label={t("Refresh")}
              onClick={refresh}
            >
              <RotateCw />
            </button>
            <button
              className="au-primary"
              type="button"
              onClick={() => {
                setError("")
                setEditing("new")
              }}
            >
              <Plus />
              {t("Add")}
            </button>
          </>
        )}
        <button
          type="button"
          className="au-icon"
          aria-label={t("Close")}
          onClick={dismiss}
        >
          <X />
        </button>
      </header>
      {error && (
        <p className="au-error" role="alert">
          {error}
        </p>
      )}
      {editing ? (
        <Editor
          plan={editing === "new" ? undefined : editing}
          busy={busy}
          cancel={dismiss}
          submit={(draft) =>
            void change(
              editing === "new"
                ? { action: "create", draft }
                : {
                    action: "update",
                    id: editing.id,
                    revision: editing.revision,
                    draft,
                  },
            )
          }
        />
      ) : (
        <div className="au-content">
          <div className="au-list">
            <div className="au-search">
              <Search />
              <input
                aria-label={t("Search automations")}
                placeholder={t("Search automations")}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            {!visible?.length ? (
              <div className="au-empty">
                <Clock3 />
                <h3>
                  {t(
                    !state
                      ? "Loading…"
                      : query
                        ? "No results"
                        : "No automations yet",
                  )}
                </h3>
                {state && !query && (
                  <>
                    <p>
                      {t(
                        "Run a task on a schedule or after a conversation event.",
                      )}
                    </p>
                    <button type="button" onClick={() => setEditing("new")}>
                      <Plus />
                      {t("New automation")}
                    </button>
                  </>
                )}
              </div>
            ) : (
              <>
                <div className="au-item au-columns">
                  <span>{t("Task")}</span>
                  <span>{t("Next run")}</span>
                </div>
                {visible.map((p) => (
                  <button
                    type="button"
                    className="au-item"
                    key={p.id}
                    aria-pressed={chosen === p.id}
                    onClick={() => {
                      setChosen(p.id)
                      setConfirm(undefined)
                    }}
                  >
                    {p.trigger.kind === "event" ? <Zap /> : <Clock3 />}
                    <span>
                      <b>{p.name}</b>
                      <small>{describe(p.trigger)}</small>
                    </span>
                    <span className={p.enabled ? "au-active" : ""}>
                      {displayNext(p)}
                    </span>
                  </button>
                ))}
              </>
            )}
          </div>
          {plan && (
            <aside>
              <div className="au-flex">
                <h3>{plan.name}</h3>
                <button
                  type="button"
                  className="au-icon"
                  aria-label={t("Close details")}
                  onClick={() => setChosen(undefined)}
                >
                  <X />
                </button>
              </div>
              <p className="au-prompt">{plan.prompt}</p>
              <small>
                {describe(plan.trigger)}
                {plan.trigger.kind === "cron"
                  ? ` ${plan.trigger.timezone}`
                  : ""}{" "}
                · {t(targets[plan.target])}
                {plan.weixin ? ` · ${t("WeChat")}` : ""}
              </small>
              <div className="au-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => action(plan, "run")}
                >
                  <Play />
                  {t("Run now")}
                </button>
                {!(
                  plan.trigger.kind === "once" && plan.trigger.at <= Date.now()
                ) && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      action(plan, plan.enabled ? "pause" : "resume")
                    }
                  >
                    {plan.enabled ? <Pause /> : <RotateCw />}
                    {t(plan.enabled ? "Pause" : "Resume")}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t("Edit")}
                  onClick={() => setEditing(plan)}
                >
                  <Pencil />
                </button>
                <button
                  type="button"
                  aria-label={t("Delete")}
                  onClick={() => setConfirm(plan.id)}
                >
                  <Trash2 />
                </button>
              </div>
              {confirm === plan.id && (
                <div className="au-actions">
                  <button
                    type="button"
                    className="au-danger"
                    onClick={() => action(plan, "delete")}
                  >
                    {t("Delete automation?")}
                  </button>
                  <button type="button" onClick={() => setConfirm(undefined)}>
                    {t("Cancel")}
                  </button>
                </div>
              )}
              <h4>
                <History />
                {t("Run history")}
              </h4>
              {!runs.length && <small>{t("No runs yet")}</small>}
              {runs.map((r) => (
                <div className="au-run" key={r.id}>
                  <div className="au-flex">
                    <b>{t(statuses[r.status])}</b>
                    <small>{timeString(r.at)}</small>
                  </div>
                  {r.detail && <p>{r.detail}</p>}
                  {r.delivery && (
                    <small>
                      {t(
                        r.delivery === "sent"
                          ? "Sent to WeChat"
                          : "WeChat delivery failed",
                      )}
                    </small>
                  )}
                  {r.sessionId && (
                    <button
                      type="button"
                      onClick={() => {
                        if (r.sessionId) void select(r.sessionId)
                        onClose()
                      }}
                    >
                      {t("Open conversation")}
                      <ArrowUpRight />
                    </button>
                  )}
                </div>
              ))}
            </aside>
          )}
        </div>
      )}
    </dialog>,
    document.body,
  )
}

function dateField(at: number) {
  return new Date(at - new Date(at).getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16)
}

function Editor({
  plan,
  busy,
  cancel,
  submit,
}: {
  plan: Automation | undefined
  busy: boolean
  cancel: () => void
  submit: (d: AutomationDraft) => void
}) {
  const { t } = useTranslation()
  const projects = useSidebarStore((s) => s.projects)
  const api = useSessionStore((s) => s.apiBase)
  const [sessions, setSessions] = useState<ApiSessionSummary[]>([])
  const [providers, setProviders] = useState<readonly ApiProviderSummary[]>([])
  const [loadError, setLoadError] = useState("")
  const initial = plan?.trigger
  const calendar =
    initial?.kind === "cron" ? calendarFields(initial.expression) : undefined
  const [event, setEvent] = useState(initial?.kind === "event")
  const [freq, setFreq] = useState<Frequency>(
    initial?.kind === "once"
      ? "Once"
      : initial?.kind === "interval"
        ? "Interval"
        : initial?.kind === "cron"
          ? (calendar?.frequency ?? "Custom cron")
          : "Weekdays",
  )
  const [name, setName] = useState(plan?.name ?? "")
  const [prompt, setPrompt] = useState(plan?.prompt ?? "")
  const [at, setAt] = useState(calendar?.time ?? "09:00")
  const [day, setDay] = useState(calendar?.day ?? "1")
  const [once, setOnce] = useState(() =>
    dateField(initial?.kind === "once" ? initial.at : Date.now() + 3600000),
  )
  const [minutes, setMinutes] = useState(
    String(initial?.kind === "interval" ? initial.minutes : 30),
  )
  const [cron, setCron] = useState(
    initial?.kind === "cron" ? initial.expression : "0 9 * * 1-5",
  )
  const [zone, setZone] = useState(
    initial?.kind === "cron"
      ? initial.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone,
  )
  const [source, setSource] = useState(
    initial?.kind === "event" ? (initial.sessionId ?? "") : "",
  )
  const [outcome, setOutcome] = useState(
    initial?.kind === "event" ? initial.outcome : "failed",
  )
  const [target, setTarget] = useState(plan?.target ?? "new")
  const [project, setProject] = useState(plan?.projectId ?? "")
  const [session, setSession] = useState(plan?.sessionId ?? "")
  const [access, setAccess] = useState(plan?.access ?? "none")
  const [notify, setNotify] = useState(plan?.notify ?? "failure")
  const [catchUp, setCatchUp] = useState(plan?.catchUp ?? false)
  const [model, setModel] = useState(plan?.model)
  useEffect(() => {
    let live = true
    const client = getAppRpcClient(api)
    const fail = (e: unknown) => {
      if (live) setLoadError(String(e))
    }
    void client
      .request("provider/list", {})
      .then((r) => {
        if (live) setProviders(r.providers)
      })
      .catch(fail)
    async function load() {
      let cursor: string | undefined
      const all: ApiSessionSummary[] = []
      do {
        const page = await client.request("workbench/list", {
          ...(cursor ? { cursor } : {}),
          archived: false,
        })
        if (!live) return
        for (const s of page.sessions)
          if (!("engineId" in s) && !s.parentSessionId && !s.placement)
            all.push(s)
        cursor = page.nextCursor
      } while (cursor)
      setSessions(all)
    }
    void load().catch(fail)
    return () => {
      live = false
    }
  }, [api])
  const models = providers.flatMap((p) =>
    p.models
      .filter((m) => m.visible !== false)
      .map((m) => ({ ...m, provider: p.name })),
  )
  const selected = models.find(
    (m) => m.provider === model?.provider && m.id === model?.model,
  )
  const [h, m] = at.split(":")
  const expression =
    freq === "Custom cron"
      ? cron
      : `${Number(m)} ${Number(h)} ${freq === "Monthly" ? day : "*"} * ${freq === "Weekly" ? day : freq === "Weekdays" ? "1-5" : "*"}`
  const trigger: AutomationTrigger = event
    ? { kind: "event", outcome, ...(source ? { sessionId: source } : {}) }
    : freq === "Interval"
      ? { kind: "interval", minutes: Number(minutes) }
      : freq === "Once"
        ? { kind: "once", at: new Date(once).getTime() }
        : { kind: "cron", expression, timezone: zone }
  const next = previewOccurrence(trigger, Date.now())
  const valid = event ? Boolean(project || source) : next !== undefined
  const needsProject = target !== "existing" || (event && !source)
  const choices = sessions.map((s) => (
    <option key={s.id} value={s.id}>
      {s.title || s.id}
    </option>
  ))
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        if (!valid || !prompt.trim() || busy) return
        submit({
          name,
          prompt,
          trigger,
          target,
          access,
          notify,
          catchUp,
          ...(needsProject && project ? { projectId: project } : {}),
          ...(target === "existing"
            ? { sessionId: session }
            : model
              ? { model }
              : {}),
        })
      }}
    >
      <div className="au-scroll">
        <div className="au-compose">
          <input
            aria-label={t("Automation name")}
            placeholder={t("Name (optional)")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <textarea
            rows={3}
            required
            aria-label={t("Task description")}
            placeholder={t("What should Mate do?")}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </div>
        <div className="au-fields">
          <div className="au-line">
            <span>{t("Trigger")}</span>
            <div className="au-switch">
              <button
                type="button"
                aria-pressed={!event}
                onClick={() => setEvent(false)}
              >
                <Clock3 />
                {t("Time")}
              </button>
              {!plan?.weixin && (
                <button
                  type="button"
                  aria-pressed={event}
                  onClick={() => setEvent(true)}
                >
                  <Zap />
                  {t("Event")}
                </button>
              )}
            </div>
          </div>
          {event ? (
            <>
              <label>
                {t("Event source")}
                <select
                  value={source}
                  onChange={(e) => setSource(e.target.value)}
                >
                  <option value="">{t("Conversations in project")}</option>
                  {choices}
                </select>
              </label>
              <label>
                {t("When")}
                <select
                  value={outcome}
                  onChange={(e) =>
                    setOutcome(
                      e.target.value === "failed" ? "failed" : "completed",
                    )
                  }
                >
                  <option value="failed">{t("Conversation failed")}</option>
                  <option value="completed">
                    {t("Conversation finished")}
                  </option>
                </select>
              </label>
            </>
          ) : (
            <>
              <label>
                {t("Repeat")}
                <select
                  value={freq}
                  onChange={(e) => {
                    setFreq(e.target.value as Frequency)
                    setDay("1")
                  }}
                >
                  {frequencies.map((f) => (
                    <option value={f} key={f}>
                      {t(f)}
                    </option>
                  ))}
                </select>
              </label>
              {freq === "Weekly" && (
                <label>
                  {t("Day")}
                  <select value={day} onChange={(e) => setDay(e.target.value)}>
                    {weekdays.map((d, i) => (
                      <option key={d} value={i}>
                        {t(d)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {freq === "Monthly" && (
                <label>
                  {t("Day")}
                  <input
                    required
                    type="number"
                    min="1"
                    max="31"
                    value={day}
                    onChange={(e) => setDay(e.target.value)}
                  />
                </label>
              )}
              {freq === "Once" ? (
                <label>
                  {t("Local date and time")}
                  <input
                    required
                    type="datetime-local"
                    value={once}
                    onChange={(e) => setOnce(e.target.value)}
                  />
                </label>
              ) : freq === "Interval" ? (
                <label>
                  {t("Minutes")}
                  <input
                    required
                    type="number"
                    min="1"
                    value={minutes}
                    onChange={(e) => setMinutes(e.target.value)}
                  />
                </label>
              ) : freq === "Custom cron" ? (
                <label>
                  {t("Cron expression")}
                  <input
                    required
                    value={cron}
                    onChange={(e) => setCron(e.target.value)}
                  />
                </label>
              ) : (
                <label>
                  {t("Time")}
                  <input
                    required
                    type="time"
                    value={at}
                    onChange={(e) => setAt(e.target.value)}
                  />
                </label>
              )}
              {trigger.kind === "cron" && (
                <label>
                  {t("Time zone")}
                  <input
                    value={zone}
                    onChange={(e) => setZone(e.target.value)}
                    list="au-zones"
                  />
                  <datalist id="au-zones">
                    {Intl.supportedValuesOf("timeZone").map((z) => (
                      <option key={z}>{z}</option>
                    ))}
                  </datalist>
                </label>
              )}
            </>
          )}
          {!plan?.weixin && needsProject && (
            <label>
              {t("Project")}
              <select
                value={project}
                onChange={(e) => setProject(e.target.value)}
              >
                <option value="">
                  {t(event && !source ? "Select project" : "Default workspace")}
                </option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label>
            {t("Run in")}
            <select
              value={target}
              onChange={(e) =>
                setTarget(e.target.value as Automation["target"])
              }
            >
              {Object.entries(targets).map(([k, v]) =>
                plan?.weixin && k === "existing" ? null : (
                  <option key={k} value={k}>
                    {t(v)}
                  </option>
                ),
              )}
            </select>
          </label>
          {target === "existing" && (
            <label>
              {t("Conversation")}
              <select
                required
                value={session}
                onChange={(e) => setSession(e.target.value)}
              >
                <option value="">{t("Select conversation")}</option>
                {choices}
              </select>
            </label>
          )}
        </div>
        <div className="au-preview" data-valid={valid}>
          {valid ? <Check /> : <Clock3 />}
          {event
            ? t(
                valid
                  ? "Only user-initiated runs will trigger this automation."
                  : "Select a source conversation or project.",
              )
            : valid && next
              ? `${t("Next run")} · ${new Date(next).toLocaleString()}`
              : t("Choose a valid future schedule.")}
        </div>
        <details>
          <summary>
            <ChevronRight />
            {t("Advanced")}
            <small>
              {t(
                access === "none"
                  ? "No tools"
                  : access === "read"
                    ? "Read project files"
                    : "Web search",
              )}
            </small>
          </summary>
          <div className="au-fields">
            {target !== "existing" && (
              <label>
                {t("Model")}
                <select
                  value={
                    model ? JSON.stringify([model.provider, model.model]) : ""
                  }
                  onChange={(e) => {
                    const found = models.find(
                      (x) =>
                        JSON.stringify([x.provider, x.id]) === e.target.value,
                    )
                    setModel(
                      found
                        ? { provider: found.provider, model: found.id }
                        : undefined,
                    )
                  }}
                >
                  <option value="">{t("Default model")}</option>
                  {models.map((x) => (
                    <option
                      key={JSON.stringify([x.provider, x.id])}
                      value={JSON.stringify([x.provider, x.id])}
                    >
                      {x.displayName || x.id} · {x.provider}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {target !== "existing" && model && selected?.efforts?.length ? (
              <label>
                {t("Reasoning effort")}
                <select
                  value={model.effort ?? ""}
                  onChange={(e) =>
                    setModel({
                      provider: model.provider,
                      model: model.model,
                      ...(e.target.value ? { effort: e.target.value } : {}),
                    })
                  }
                >
                  <option value="">{t("Default")}</option>
                  {selected.efforts.map((x) => (
                    <option key={x}>{x}</option>
                  ))}
                </select>
              </label>
            ) : null}
            <label>
              {t("Tool access")}
              <select
                value={access}
                onChange={(e) =>
                  setAccess(e.target.value as Automation["access"])
                }
              >
                <option value="none">{t("No tools")}</option>
                {!plan?.weixin && (
                  <option value="read">{t("Read project files")}</option>
                )}
                <option value="web">{t("Web search")}</option>
              </select>
            </label>
            <label>
              {t("Desktop notifications")}
              <select
                value={notify}
                onChange={(e) =>
                  setNotify(e.target.value as Automation["notify"])
                }
              >
                <option value="failure">{t("Only on failure")}</option>
                <option value="always">{t("Every run")}</option>
                <option value="silent">{t("Silent")}</option>
              </select>
            </label>
            {!event && (
              <label>
                {t("Catch up once after downtime")}
                <input
                  type="checkbox"
                  checked={catchUp}
                  onChange={(e) => setCatchUp(e.target.checked)}
                />
              </label>
            )}
          </div>
        </details>
        {loadError && <p className="au-error">{loadError}</p>}
      </div>
      <footer>
        <small>
          {plan?.weixin
            ? t("Sends results to WeChat")
            : t("Runs while the local service is online")}
        </small>
        <button type="button" onClick={cancel}>
          {t("Cancel")}
        </button>
        <button
          type="submit"
          className="au-primary"
          disabled={busy || !prompt.trim() || !valid}
        >
          {t(plan ? "Save" : "Create")}
        </button>
      </footer>
    </form>
  )
}
