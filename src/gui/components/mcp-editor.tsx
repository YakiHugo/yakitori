import { ChevronRight, Folder, Globe } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import type { McpSettingsEntry } from "../../protocol/configuration.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { parseMcpSetup } from "./mcp-setup.ts"
import { Button } from "./ui/button.tsx"

export type McpEdit = Readonly<{ name: string; entry: McpSettingsEntry }>

export function McpEditor({
  edit,
  path,
  projectName,
  existingNames,
  saving,
  error,
  close,
  save,
}: Readonly<{
  edit: McpEdit
  path: string
  projectName: string | undefined
  existingNames: ReadonlySet<string>
  saving: boolean
  error: string | undefined
  close(): void
  save(name: string, entry: McpSettingsEntry | undefined): void
}>) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const options = useRef<HTMLDetailsElement>(null)
  const { entry } = edit
  const adding = !edit.name
  const [input, setInput] = useState("")
  const [customName, setCustomName] = useState<string>()
  const setup = adding && input.trim() ? parseMcpSetup(input) : undefined
  const suggested = setup && "name" in setup ? setup.name : ""
  const name = edit.name || customName?.trim() || suggested
  const local = adding
    ? !!(setup && "entry" in setup && setup.entry.command)
    : entry.command !== undefined
  const [confirm, setConfirm] = useState(false)
  const [validation, setValidation] = useState("")
  const [url, setUrl] = useState(entry.url ?? "")
  const [command, setCommand] = useState(entry.command ?? "")
  const [args, setArgs] = useState(entry.args?.join("\n") ?? "")
  const [cwd, setCwd] = useState(entry.cwd ?? "")
  const [required, setRequired] = useState(entry.required === true)
  useEffect(() => {
    const current = dialog.current
    current?.showModal()
    return () => current?.close()
  }, [])
  function submit() {
    if (saving) return
    if (confirm) {
      save(edit.name, undefined)
      return
    }
    if (adding && (!setup || "error" in setup))
      return setValidation(
        setup?.error === "address"
          ? t("Enter an HTTP or HTTPS URL without embedded credentials.")
          : t(
              "Paste a server URL or a single startup command. Check that quotes are closed.",
            ),
      )
    if (
      adding &&
      (existingNames.has(name) ||
        ["__proto__", "constructor", "prototype"].includes(name))
    ) {
      if (options.current) options.current.open = true
      return setValidation(
        existingNames.has(name)
          ? t("A server with this name already exists.")
          : t("Enter a valid server name."),
      )
    }
    const next = { ...(setup && "entry" in setup ? setup.entry : entry) }
    if (!adding && local) {
      if (!command.trim()) return setValidation(t("Enter a startup command."))
      next.command = command.trim()
      if (args !== entry.args?.join("\n")) {
        if (args) next.args = args.split("\n")
        else delete next.args
      }
    } else if (!adding) {
      const parsed = URL.parse(url.trim())
      if (
        !parsed ||
        !["http:", "https:"].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password
      )
        return setValidation(
          t("Enter an HTTP or HTTPS URL without embedded credentials."),
        )
      if (
        entry.url &&
        entry.url !== url.trim() &&
        (entry.http_headers ||
          entry.env_http_headers ||
          entry.bearer_token_env_var ||
          entry.oauth)
      )
        return setValidation(
          t(
            "This server uses custom authentication. Review its credentials and change the URL in config.toml.",
          ),
        )
      next.url = url.trim()
    }
    if (local) {
      if (cwd.trim()) next.cwd = cwd.trim()
      else delete next.cwd
    }
    if (required || entry.required !== undefined) next.required = required
    setValidation("")
    save(name, next)
  }
  return (
    <dialog
      ref={dialog}
      className="mcp-editor"
      aria-labelledby="mcp-title"
      onCancel={(event) => {
        event.preventDefault()
        if (!saving) close()
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          submit()
        }}
      >
        <div className="mcp-line">
          <h3 id="mcp-title">
            {confirm
              ? t("Delete {0}?", edit.name)
              : adding
                ? t("Add server")
                : t("Edit {0}", edit.name)}
          </h3>
          <span className="mcp-scope" title={path}>
            {projectName ? <Folder size={14} /> : <Globe size={14} />}
            {projectName ?? t("Global")}
          </span>
        </div>
        {confirm ? (
          <>
            <p>
              {t("This removes the server and its tool rules from this file.")}
            </p>
            <code className="mcp-path">{path}</code>
          </>
        ) : (
          <>
            {adding ? (
              <label>
                {t("Paste a server URL or startup command")}
                <textarea
                  rows={2}
                  required
                  spellCheck={false}
                  value={input}
                  placeholder="https://mcp.example.com/mcp"
                  onChange={(e) => {
                    setValidation("")
                    setInput(e.target.value)
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return
                    e.preventDefault()
                    if (input.trim()) e.currentTarget.form?.requestSubmit()
                  }}
                />
              </label>
            ) : local ? (
              <>
                <label>
                  {t("Startup command")}
                  <input
                    required
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    placeholder="npx"
                  />
                </label>
                <label>
                  {t("Arguments (one per line)")}
                  <textarea
                    rows={3}
                    value={args}
                    onChange={(e) => setArgs(e.target.value)}
                  />
                </label>
              </>
            ) : (
              <label>
                {t("Server URL")}
                <input
                  required
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://example.com/mcp"
                />
              </label>
            )}
            {local && (
              <p>
                {t(
                  "Only use commands you trust. This process runs with your account permissions.",
                )}
              </p>
            )}
            <details ref={options} className="mcp-options">
              <summary>
                <ChevronRight size={14} />
                {t("More options")}
                {adding && name && <span>{t("Add as {0}", name)}</span>}
              </summary>
              {adding && (
                <label>
                  {t("Name")}
                  <input
                    value={customName ?? suggested}
                    placeholder={suggested || t("Automatic")}
                    onChange={(e) => {
                      setValidation("")
                      setCustomName(e.target.value)
                    }}
                  />
                </label>
              )}
              {local && (
                <label>
                  {t("Working directory")}
                  <input value={cwd} onChange={(e) => setCwd(e.target.value)} />
                </label>
              )}
              <label className="mcp-required">
                <input
                  type="checkbox"
                  checked={required}
                  onChange={(e) => setRequired(e.target.checked)}
                />
                {t("Require a connection before starting a session")}
              </label>
              <code className="mcp-path">{path}</code>
            </details>
          </>
        )}
        {(validation || error) && <p role="alert">{validation || error}</p>}
        <footer>
          {edit.name && !confirm && (
            <Button
              variant="ghost"
              className="mr-auto text-destructive"
              type="button"
              disabled={saving}
              onClick={() => {
                setConfirm(true)
                setValidation("")
              }}
            >
              {t("Delete")}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={close}
          >
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            disabled={saving || (adding && !input.trim())}
            variant={confirm ? "destructive" : "default"}
          >
            {confirm ? t("Delete") : adding ? t("Add") : t("Save")}
          </Button>
        </footer>
      </form>
    </dialog>
  )
}
