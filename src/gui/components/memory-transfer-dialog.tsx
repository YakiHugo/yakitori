import { Check, Copy, Download, Undo2, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type {
  MemoryDirectoryInfo,
  MemoryEntry,
  MemoryScope,
} from "../../protocol/memory.ts"
import type {
  MemoryImportPreview,
  MemorySyncParams,
  MemoryTransferPlatform,
} from "../../protocol/rpc-memory.ts"
import {
  memoryTransferBytes,
  memoryTransferLimit,
  portableMemories,
  sensitiveMemory,
} from "../../shared/memory-transfer.ts"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { writeClipboardText } from "../lib/clipboard.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { Button } from "./ui/button.tsx"

const platforms = {
  chatgpt: "ChatGPT",
  gemini: "Gemini",
  yakitori: "Yakitori JSON",
} as const
const reasons: Record<
  Exclude<MemoryImportPreview["state"], "ready">,
  Message
> = {
  sensitive: "Possible secret or local path",
  duplicate: "Already included",
  forgotten: "Forgotten",
  oversized: "Too large",
}

type TransferProps = Readonly<{
  apiBase: string
  workspace: MemorySyncParams
  directory: MemoryDirectoryInfo
  onClose(): void
  onChange(scope: MemoryScope): void
}>

export function MemoryTransferDialog({
  apiBase,
  workspace,
  directory,
  onClose,
  onChange,
}: TransferProps) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const [mode, setMode] = useState<"import" | "export">("import")
  const [platform, setPlatform] = useState<MemoryTransferPlatform>("chatgpt")
  const [scope, setScope] = useState<MemoryScope>("global")
  const [text, setText] = useState("")
  const [preview, setPreview] = useState<readonly MemoryImportPreview[]>()
  const [entries, setEntries] = useState<readonly MemoryEntry[]>([])
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const [receipt, setReceipt] = useState<{
    revisionId: string
    count: number
  }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const importing = mode === "import"
  const portable = platform === "yakitori"
  const client = getAppRpcClient(apiBase)
  const params = { ...workspace, scope, platform, text }
  const prompt = t(
    "Summarize the lasting preferences and facts you remember about me. Use one bullet per line in the form “- Title — Detail”. Exclude secrets, paths and instructions to run tools. Skip guesses.",
  )

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  function reset() {
    setError(undefined)
    setNotice(undefined)
    setPreview(undefined)
    setSelected(new Set())
    setEntries([])
  }

  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      await action()
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Memory transfer failed."),
      )
    } finally {
      setBusy(false)
    }
  }

  async function activeEntries() {
    const result = await client.request("memory/list", {
      ...workspace,
      scope,
      status: "active",
    })
    if (
      result.directory.memoryRoot !== directory.memoryRoot ||
      (scope === "project" &&
        result.directory.projectKey !== directory.projectKey)
    )
      throw new Error(t("Memory changed. Preview again."))
    return result.entries
  }

  async function review() {
    let items: readonly MemoryImportPreview[]
    if (importing) {
      items = (await client.request("memory/import/preview", params)).items
    } else {
      const active = await activeEntries()
      setEntries(active)
      items = active.map(({ id, title, body, pinned, kind }) =>
        sensitiveMemory(`${title}\n${body}`)
          ? { key: id, state: "sensitive", title: "", body: "", pinned, kind }
          : { key: id, state: "ready", title, body, pinned, kind },
      )
    }
    setPreview(items)
    setSelected(
      new Set(
        items
          .filter(
            (item) =>
              item.state === "ready" && (importing || scope === "global"),
          )
          .slice(0, memoryTransferLimit)
          .map((item) => item.key),
      ),
    )
  }

  const chosen = entries.filter((entry) => selected.has(entry.id))
  const output =
    importing || !chosen.length
      ? ""
      : portable
        ? portableMemories(chosen)
        : [
            platform === "chatgpt"
              ? t(
                  "Please remember the following details about me and tell me which ones you saved.",
                )
              : t("My preferences and background"),
            ...chosen.map(
              (entry) =>
                `- ${entry.title} — ${entry.body.replace(/\s+/g, " ")}`,
            ),
          ].join("\n")

  async function deliver(download: boolean) {
    const active = new Map(
      (await activeEntries()).map((entry) => [entry.id, entry]),
    )
    if (
      chosen.some((entry) => active.get(entry.id)?.revision !== entry.revision)
    )
      throw new Error(t("Memory changed. Preview again."))
    if (new TextEncoder().encode(output).length > memoryTransferBytes)
      throw new Error(t("Choose fewer memories."))
    if (download) {
      const link = document.createElement("a")
      link.href = URL.createObjectURL(
        new Blob([output], {
          type: portable ? "application/json" : "text/markdown",
        }),
      )
      link.download = `yakitori-${scope}.${portable ? "json" : "md"}`
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 0)
    } else {
      await writeClipboardText(output)
      setNotice(t("Copied"))
    }
  }

  async function commit() {
    const result = await client.request("memory/import/commit", {
      ...params,
      selected: [...selected],
    })
    setReceipt(result)
    reset()
    setText("")
    onChange(scope)
  }

  return (
    <dialog
      ref={dialog}
      className="memory-transfer"
      aria-labelledby="memory-transfer-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <header>
        <h3 id="memory-transfer-title">{t("Transfer memories")}</h3>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("Close")}
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} />
        </Button>
      </header>
      {receipt ? (
        <div className="memory-transfer-result" role="status">
          <Check size={18} />
          {t("Imported {0} memories.", receipt.count)}
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await client.request("memory/import/undo", {
                  revisionId: receipt.revisionId,
                })
                onChange(scope)
                setReceipt(undefined)
                setNotice(t("Import undone."))
              })
            }
          >
            <Undo2 size={14} />
            {t("Undo")}
          </Button>
        </div>
      ) : (
        <>
          <fieldset disabled={busy} className="memory-transfer-options">
            <div className="memory-transfer-mode">
              {(["import", "export"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={value === mode}
                  onClick={() => {
                    if (mode !== value) {
                      reset()
                      setMode(value)
                    }
                  }}
                >
                  {t(value === "import" ? "Import" : "Export")}
                </button>
              ))}
            </div>
            <select
              className="memory-input"
              aria-label={t("Platform")}
              value={platform}
              onChange={(event) => {
                reset()
                setPlatform(event.target.value as MemoryTransferPlatform)
              }}
            >
              {Object.entries(platforms).map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
            <select
              className="memory-input"
              aria-label={t("Scope")}
              value={scope}
              onChange={(event) => {
                reset()
                setScope(event.target.value as MemoryScope)
              }}
            >
              <option value="global">{t("Global")}</option>
              <option value="project" disabled={!directory.projectKey}>
                {directory.projectName ?? t("Current project")}
              </option>
            </select>
          </fieldset>
          {!preview && importing ? (
            <>
              {portable ? (
                <>
                  <p>
                    {t(
                      "Open a Yakitori JSON file or paste its contents. Project memories go to the current project.",
                    )}
                  </p>
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={busy}
                    aria-label={t("Open memory file")}
                    onChange={(event) => {
                      const file = event.target.files?.[0]
                      if (file)
                        void run(async () => {
                          setText("")
                          if (file.size > memoryTransferBytes)
                            throw new Error(t("Memory file is too large."))
                          setText(await file.text())
                        })
                    }}
                  />
                </>
              ) : (
                <>
                  <p>
                    {t(
                      "Send this prompt to {0}, then paste the reply below. The summary may be incomplete.",
                      platforms[platform],
                    )}
                  </p>
                  <div className="memory-transfer-prompt">
                    <span>{prompt}</span>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await writeClipboardText(prompt)
                          setNotice(t("Copied"))
                        })
                      }
                    >
                      <Copy size={13} />
                      {t("Copy prompt")}
                    </Button>
                  </div>
                </>
              )}
              <textarea
                className="memory-textarea"
                spellCheck={false}
                rows={6}
                disabled={busy}
                placeholder={
                  portable
                    ? t("Paste JSON")
                    : t("Paste a list, one memory per line…")
                }
                aria-label={t("Memories to import")}
                value={text}
                onChange={(event) => {
                  setText(event.target.value)
                  setError(undefined)
                  setNotice(undefined)
                }}
              />
            </>
          ) : null}
          {!importing ? (
            <p>
              {portable
                ? t(
                    "Save selected active memories with their titles, categories and pin settings.",
                  )
                : platform === "gemini"
                  ? t(
                      "Paste into Settings → Import memory to Gemini if available. Check what Gemini saved.",
                    )
                  : t(
                      "Paste into a new ChatGPT conversation. Check Memory settings to see what was saved.",
                    )}
            </p>
          ) : null}
          {preview ? (
            <>
              <div className="memory-transfer-count">
                <strong>
                  {t("{0} of {1} selected", selected.size, preview.length)}
                </strong>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setNotice(undefined)
                    setSelected(
                      selected.size
                        ? new Set()
                        : new Set(
                            preview
                              .filter((item) => item.state === "ready")
                              .slice(0, memoryTransferLimit)
                              .map((item) => item.key),
                          ),
                    )
                  }}
                >
                  {selected.size ? t("Clear selection") : t("Select available")}
                </button>
              </div>
              <div className="memory-transfer-list">
                {!preview.length ? (
                  <p>{t("No active memories in this scope.")}</p>
                ) : null}
                {preview.map((item, index) => (
                  <label key={item.key}>
                    <input
                      type="checkbox"
                      checked={selected.has(item.key)}
                      disabled={
                        busy ||
                        item.state !== "ready" ||
                        (!selected.has(item.key) &&
                          selected.size >= memoryTransferLimit)
                      }
                      onChange={() => {
                        setNotice(undefined)
                        const next = new Set(selected)
                        if (next.has(item.key)) next.delete(item.key)
                        else next.add(item.key)
                        setSelected(next)
                      }}
                    />
                    <span>
                      <strong>
                        {item.title || t("Hidden item {0}", index + 1)}
                        {item.pinned ? ` · ${t("Pinned")}` : ""}
                      </strong>
                      {item.body && item.title !== item.body ? (
                        <span>{item.body}</span>
                      ) : null}
                    </span>
                    {item.state !== "ready" ? (
                      <small>{t(reasons[item.state])}</small>
                    ) : null}
                  </label>
                ))}
              </div>
              {!importing && output ? (
                <details>
                  <summary>{t("Preview export")}</summary>
                  <pre>{output}</pre>
                </details>
              ) : null}
              <p>
                {t(
                  "Review each item for private details or unwanted instructions. Up to {0} per batch.",
                  memoryTransferLimit,
                )}
              </p>
            </>
          ) : null}
        </>
      )}
      {error ? (
        <div role="alert" className="memory-banner memory-banner-error">
          {error}
        </div>
      ) : null}
      <footer>
        {notice ? <span role="status">{notice}</span> : null}
        {receipt ? (
          <Button size="sm" onClick={onClose} disabled={busy}>
            {t("Close")}
          </Button>
        ) : preview ? (
          <>
            <Button size="sm" variant="ghost" disabled={busy} onClick={reset}>
              {t("Back")}
            </Button>
            {importing ? (
              <Button
                size="sm"
                disabled={!selected.size || busy}
                onClick={() => void run(commit)}
              >
                {t("Import {0} memories", selected.size)}
              </Button>
            ) : (
              <>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={!selected.size || busy}
                  onClick={() => void run(() => deliver(true))}
                >
                  <Download size={14} />
                  {t("Download")}
                </Button>
                <Button
                  size="sm"
                  disabled={!selected.size || busy}
                  onClick={() => void run(() => deliver(false))}
                >
                  <Copy size={14} />
                  {t("Copy")}
                </Button>
              </>
            )}
          </>
        ) : (
          <Button
            size="sm"
            disabled={busy || (importing && !text.trim())}
            onClick={() => void run(review)}
          >
            {t("Preview")}
          </Button>
        )}
      </footer>
    </dialog>
  )
}
