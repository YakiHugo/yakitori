import { ArrowUpRight, ChevronDown, Plus, UserRound } from "lucide-react"
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react"
import type { MateDirectory, MateTaskPage } from "../../protocol/mate-mode.ts"
import { openCompletion } from "../completion-navigation.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"

type Chat = MateDirectory["conversations"][number]
const Directory = createContext<
  | {
      directory?: MateDirectory | undefined
      chat?: Chat | undefined
      busy: boolean
      open(mateId?: string, sessionId?: string): Promise<void>
      error?: string | undefined
    }
  | undefined
>(undefined)

export function MateWorkspace({ children }: { children: ReactNode }) {
  const apiBase = useSessionStore((s) => s.apiBase)
  const sessionId = useSessionStore((s) => s.selection.sessionId)
  const client = getAppRpcClient(apiBase)
  const { t } = useTranslation()
  const [directory, setDirectory] = useState<MateDirectory>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const last = useRef<string | undefined>(undefined)
  const chat = directory?.conversations.find((c) => c.sessionId === sessionId)
  useEffect(() => {
    if (chat) last.current = chat.sessionId
  }, [chat])
  useEffect(() => {
    let version = 0
    setDirectory(undefined)
    last.current = undefined
    const refresh = () => {
      const current = ++version
      void client.request("mate/list", {}).then(
        (result) => {
          if (current === version) setDirectory(result)
        },
        () => {
          if (current === version) setDirectory(undefined)
        },
      )
    }
    refresh()
    const unsubscribe = client.subscribeToMateChanges(refresh)
    const sidebar = client.subscribeToSidebarChanges((change) => {
      if (change.removedSessionId || change.sidebar) refresh()
    })
    return () => {
      version++
      unsubscribe()
      sidebar()
    }
  }, [client])

  async function open(mateId?: string, existing?: string) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    const revision = useSessionStore.getState().sessionSelectionIntentRevision
    try {
      const data = directory ?? (await client.request("mate/list", {}))
      if (!directory) setDirectory(data)
      const previous = data.conversations.find(
        (c) => c.sessionId === last.current,
      )
      const target =
        existing ??
        (!mateId && previous
          ? previous.sessionId
          : (
              await client.request("mate/open", {
                mateId: mateId ?? data.defaultMateId,
              })
            ).sessionId)
      if (
        useSessionStore.getState().sessionSelectionIntentRevision === revision
      )
        await openCompletion({ apiBase, sessionId: target })
    } catch {
      setError(t("Could not open Mate. Try again."))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Directory value={{ directory, chat, open, busy, error }}>
      {children}
    </Directory>
  )
}

export function MateEntry() {
  const state = useContext(Directory)
  const { t } = useTranslation()
  if (!state) return null
  const running =
    state.directory?.conversations.reduce((total, c) => total + c.running, 0) ??
    0
  return (
    <>
      <button
        type="button"
        className="sidebar-row w-full aria-current:bg-emerald-500/10 aria-current:text-emerald-800 dark:aria-current:text-emerald-300"
        aria-current={!!state.chat}
        disabled={state.busy}
        onClick={() => void state.open()}
      >
        <UserRound size={16} />
        <span className="flex-1 text-left">Mate</span>
        {running > 0 && (
          <span className="text-xs tabular-nums">
            {t("{0} running", running)}
          </span>
        )}
      </button>
      {state.error && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {state.error}
        </p>
      )}
    </>
  )
}

export function MateWelcome({ fallback }: { fallback: ReactNode }) {
  const state = useContext(Directory)
  const { t } = useTranslation()
  if (!state?.chat) return fallback
  const mate = state.directory?.mates.find((m) => m.id === state.chat?.mateId)
  return (
    <div className="mx-auto max-w-md px-6 text-center">
      <h2 className="break-words text-xl font-semibold">
        {t("Chat with {0}", mate?.name ?? "Mate")}
      </h2>
      <p className="mt-2 text-sm text-muted-foreground">
        {state.chat.mode === "super_agent"
          ? t("Delegate longer tasks and follow their progress here.")
          : t("Turn on Super Agent to delegate longer tasks.")}
      </p>
    </div>
  )
}

export function MateBar() {
  const state = useContext(Directory)
  if (!state?.chat || !state.directory) return null
  return (
    <MateControls
      key={state.chat.sessionId}
      chat={state.chat}
      directory={state.directory}
      busy={state.busy}
      open={state.open}
    />
  )
}

function MateControls({
  chat,
  directory,
  busy,
  open,
}: {
  chat: Chat
  directory: MateDirectory
  busy: boolean
  open: (mateId?: string, sessionId?: string) => Promise<void>
}) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((s) => s.apiBase)
  const active = useSessionStore((s) => !!s.execution.activeTurnId)
  const client = getAppRpcClient(apiBase)
  const [adding, setAdding] = useState(false)
  const [changing, setChanging] = useState(false)
  const [error, setError] = useState(false)
  const superAgent = chat.mode === "super_agent"
  async function toggle() {
    setChanging(true)
    setError(false)
    try {
      await client.request("session/mateMode", {
        sessionId: chat.sessionId,
        mode: superAgent ? "normal" : "super_agent",
      })
    } catch {
      setError(true)
    } finally {
      setChanging(false)
    }
  }
  return (
    <section
      aria-label="Mate"
      className="max-h-[38vh] shrink-0 overflow-auto border-b border-border/70 px-4 py-2"
    >
      <div className="mx-auto max-w-3xl">
        <div className="flex flex-wrap items-center gap-1.5 text-sm">
          <UserRound size={16} aria-hidden />
          <select
            aria-label={t("Choose a Mate")}
            disabled={busy}
            className="max-w-[45%] truncate bg-background font-medium"
            value={chat.sessionId}
            onChange={(event) => {
              const value = event.target.value
              if (directory.mates.some((m) => m.id === value)) void open(value)
              else void open(undefined, value)
            }}
          >
            {directory.mates.map((mate) => {
              const chats = directory.conversations.filter(
                (c) => c.mateId === mate.id,
              )
              const label = `${mate.name} · ${mate.role}`
              return chats.length ? (
                chats.map((c) => (
                  <option value={c.sessionId} key={c.sessionId}>
                    {label}
                    {chats.length > 1
                      ? ` / ${c.title ?? c.sessionId.slice(-6)}`
                      : ""}
                    {c.running ? ` · ${t("{0} running", c.running)}` : ""}
                  </option>
                ))
              ) : (
                <option value={mate.id} key={mate.id}>
                  {label}
                </option>
              )
            })}
          </select>
          <button
            className="sidebar-icon"
            type="button"
            title={t("New Mate")}
            aria-label={t("New Mate")}
            onClick={() => setAdding(true)}
          >
            <Plus size={16} />
          </button>
          <button
            type="button"
            aria-pressed={superAgent}
            disabled={changing || active}
            onClick={() => void toggle()}
            title={
              active
                ? t("Wait for the current turn to finish before switching.")
                : t(
                    "Super Agent prioritizes delegating longer tasks so you can keep chatting. Tool permissions stay the same.",
                  )
            }
            className="ml-auto flex items-center gap-2 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent aria-pressed:text-foreground disabled:opacity-60"
          >
            {t("Super Agent")}
            <span
              className={`flex h-4 w-7 rounded-full p-0.5 ${superAgent ? "justify-end bg-emerald-700 dark:bg-emerald-400" : "bg-muted-foreground/50"}`}
            >
              <span className="size-3 rounded-full bg-background" />
            </span>
          </button>
        </div>
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {t(
              "Could not confirm the change. Reopen to check the current mode.",
            )}
          </p>
        )}
        {adding && <NewMate close={() => setAdding(false)} open={open} />}
        <Tasks chat={chat} />
      </div>
    </section>
  )
}

function NewMate({
  close,
  open,
}: {
  close: () => void
  open: (mateId: string) => Promise<void>
}) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((s) => s.apiBase)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const field =
    "mt-1 w-full rounded-md border border-border bg-background px-3 py-2"
  return (
    <SidebarDialog title={t("New Mate")} onClose={close} dismissible={!saving}>
      <form
        className="grid gap-3 text-sm"
        onSubmit={async (event) => {
          event.preventDefault()
          const data = new FormData(event.currentTarget)
          const name = String(data.get("name")).trim(),
            role = String(data.get("role")).trim()
          if (!name || !role || saving) return
          setSaving(true)
          try {
            const { mateId } = await getAppRpcClient(apiBase).request(
              "mate/create",
              { name, role, instructions: String(data.get("instructions")) },
            )
            close()
            await open(mateId)
          } catch {
            setSaving(false)
            setFailed(true)
          }
        }}
      >
        <label>
          {t("Mate name")}
          <input
            className={field}
            name="name"
            required
            pattern=".*\S.*"
            maxLength={100}
          />
        </label>
        <label>
          {t("Mate role")}
          <input
            className={field}
            name="role"
            required
            pattern=".*\S.*"
            maxLength={100}
          />
        </label>
        <label>
          {t("Instructions (optional)")}
          <textarea
            className={field}
            name="instructions"
            rows={4}
            maxLength={32000}
          />
        </label>
        {failed && (
          <p role="alert" className="text-destructive">
            {t(
              "Could not confirm creation. Check the Mate list before retrying.",
            )}
          </p>
        )}
        <button
          type="submit"
          disabled={saving}
          className="justify-self-end rounded-md bg-primary px-4 py-2 text-primary-foreground"
        >
          {t("Create Mate")}
        </button>
      </form>
    </SidebarDialog>
  )
}

const labels = {
  running: "Running",
  completed: "Awaiting review",
  failed: "Failed",
  interrupted: "Interrupted",
  delivery_incomplete: "Delivery unconfirmed",
  not_found: "Execution unavailable",
  truncated: "Output truncated",
  refused: "Refused",
} as const

function Tasks({ chat }: { chat: Chat }) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((s) => s.apiBase)
  const client = getAppRpcClient(apiBase)
  const [before, setBefore] = useState<number>()
  const [page, setPage] = useState<MateTaskPage>()
  const [collapsed, setCollapsed] = useState(false)
  const [error, setError] = useState(false)
  const [revision, retry] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh the visible page on receipt and acceptance notifications.
  useEffect(() => {
    let live = true
    setError(false)
    void client
      .request("mate/tasks", {
        sessionId: chat.sessionId,
        ...(before && { before }),
      })
      .then(
        (result) => {
          if (live) setPage(result)
        },
        () => {
          if (live) setError(true)
        },
      )
    return () => {
      live = false
    }
  }, [client, chat, before, revision])
  if (error)
    return (
      <button
        type="button"
        className="py-2 text-xs text-destructive"
        onClick={() => retry(revision + 1)}
      >
        {t("Could not load Mate tasks. Retry")}
      </button>
    )
  if (!page?.tasks.length && !before) return null
  return (
    <div className="mt-1 text-sm">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
        className="flex items-center gap-1 py-1 text-xs text-muted-foreground"
      >
        <ChevronDown size={14} className={collapsed ? "-rotate-90" : ""} />
        {t("Tasks for this conversation")}
      </button>
      {!collapsed && (
        <>
          {page?.tasks.map((task) => (
            <button
              type="button"
              key={task.taskId}
              title={t("Open execution conversation")}
              disabled={task.status === "not_found"}
              className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-accent disabled:opacity-60"
              onClick={() =>
                void openCompletion({
                  apiBase,
                  sessionId: task.threadId,
                  ...(task.engineId && { engineId: task.engineId }),
                }).catch(() => setError(true))
              }
            >
              <span className="font-mono text-xs text-muted-foreground">
                {task.taskId}
              </span>
              <bdi className="flex-1 truncate">{task.title}</bdi>
              <span
                className={
                  task.status === "running"
                    ? "text-xs text-emerald-700 dark:text-emerald-400"
                    : "text-xs text-muted-foreground"
                }
              >
                {t(
                  task.accepted
                    ? "Accepted"
                    : labels[task.completionReason ?? task.status],
                )}
              </span>
              <ArrowUpRight aria-hidden size={14} />
            </button>
          ))}
          {before && (
            <button
              type="button"
              className="p-2 text-xs"
              onClick={() => setBefore(undefined)}
            >
              {t("Latest tasks")}
            </button>
          )}
          {page?.nextBefore && (
            <button
              type="button"
              className="p-2 text-xs"
              onClick={() => setBefore(page.nextBefore)}
            >
              {t("Older tasks")}
            </button>
          )}
        </>
      )}
    </div>
  )
}
