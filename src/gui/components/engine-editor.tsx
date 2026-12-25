import { useState } from "react"
import { ApiErrorCode } from "../../protocol/application.ts"
import type {
  AcpEngineSettings,
  AcpProbeResult,
} from "../../protocol/engine.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { ApiRequestError, getAppRpcClient } from "../lib/rpc-client.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"
import { Input } from "./ui/field.tsx"

const textareaStyle =
  "w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 font-mono text-sm font-normal focus-visible:outline-ring"

export function EngineEditor({
  apiBase,
  id,
  configuration,
  existing,
  onWrite,
  onClose,
  onReload,
}: Readonly<{
  apiBase: string
  id: string
  configuration: AcpEngineSettings
  existing: boolean
  onWrite(id: string, configuration?: AcpEngineSettings): Promise<void>
  onClose(): void
  onReload(): void
}>) {
  const { t } = useTranslation()
  const [pending, setPending] = useState<"probe" | "write">()
  const [remove, setRemove] = useState(false)
  const [probe, setProbe] = useState<AcpProbeResult>()
  const [error, setError] = useState<string>()
  const [conflict, setConflict] = useState(false)

  async function submit(
    form: HTMLFormElement,
    action: "save" | "probe" | "remove",
  ) {
    const fields = new FormData(form)
    setPending(action === "probe" ? "probe" : "write")
    setError(undefined)
    setConflict(false)
    try {
      if (action === "remove") {
        await onWrite(id)
        return
      }
      const engineId = String(fields.get("id")).trim()
      const args = parseEditorJson(String(fields.get("args")).trim() || "[]")
      if (
        !Array.isArray(args) ||
        !args.every((arg): arg is string => typeof arg === "string")
      ) {
        throw new Error(t("Arguments must be a JSON array of strings."))
      }
      const env = parseEditorJson(String(fields.get("env")).trim() || "{}")
      if (!isEnvironment(env))
        throw new Error(
          t("Environment variables must be a JSON object with string values."),
        )
      const computer = fields.get("computer")
      const values: AcpEngineSettings = {
        ...(configuration.protocol && { protocol: configuration.protocol }),
        ...(computer === "always" || computer === "off" ? { computer } : {}),
        label: String(fields.get("label")).trim(),
        command: String(fields.get("command")),
        args,
        env,
        enabled: configuration.enabled ?? true,
      }
      if (action === "probe") {
        setProbe(
          await getAppRpcClient(apiBase).request("engine/probe", {
            id: engineId,
            configuration: values,
          }),
        )
      } else await onWrite(engineId, values)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setConflict(
        cause instanceof ApiRequestError &&
          cause.code === ApiErrorCode.Conflict,
      )
    } finally {
      setPending(undefined)
    }
  }
  return (
    <SidebarDialog
      title={t(existing ? "Edit engine" : "Add engine")}
      dismissible={!pending}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault()
          void submit(event.currentTarget, remove ? "remove" : "save")
        }}
        onChange={() => {
          setProbe(undefined)
          setError(undefined)
        }}
      >
        <fieldset disabled={!!pending} className="grid min-w-0 gap-4 text-sm">
          <div className="grid grid-cols-2 gap-3">
            <label htmlFor="engine-id" className="grid gap-1.5 font-medium">
              {t("Engine ID")}
              <Input
                id="engine-id"
                name="id"
                defaultValue={id}
                required
                readOnly={existing}
                data-autofocus={existing ? undefined : true}
                spellCheck={false}
              />
            </label>
            <label htmlFor="engine-label" className="grid gap-1.5 font-medium">
              {t("Name")}
              <Input
                id="engine-label"
                name="label"
                defaultValue={configuration.label}
                required
                data-autofocus={existing ? true : undefined}
              />
            </label>
          </div>
          <label htmlFor="engine-command" className="grid gap-1.5 font-medium">
            {t("Executable")}
            <Input
              id="engine-command"
              name="command"
              defaultValue={configuration.command}
              required
              spellCheck={false}
            />
          </label>
          <label className="grid gap-1.5 font-medium">
            {t("Arguments (JSON array)")}
            <textarea
              name="args"
              spellCheck={false}
              rows={2}
              className={textareaStyle}
              defaultValue={
                configuration.args?.length
                  ? JSON.stringify(configuration.args)
                  : ""
              }
              placeholder='["acp"]'
            />
          </label>
          <label className="grid gap-1.5 font-medium">
            {t("Environment variables (JSON object)")}
            <textarea
              name="env"
              spellCheck={false}
              rows={2}
              className={textareaStyle}
              defaultValue={
                configuration.env && Object.keys(configuration.env).length
                  ? JSON.stringify(configuration.env, null, 2)
                  : ""
              }
              placeholder="{}"
            />
          </label>
          <div className="grid gap-1.5">
            <label className="flex items-center justify-between gap-3 font-medium">
              {t("Yakitori computer use")}
              <select
                name="computer"
                className="rounded-md border border-input bg-background px-2 py-1.5 text-sm font-normal"
                defaultValue={configuration.computer ?? "auto"}
              >
                <option value="auto">{t("Automatic")}</option>
                <option value="always">{t("Always offer")}</option>
                <option value="off">{t("Off")}</option>
              </select>
            </label>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {configuration.protocol
                ? t(
                    "Automatic leaves computer use off for direct connections. Choose Always offer and start a new session after connecting your Mac. Desktop access requires approval.",
                  )
                : t(
                    "Automatic offers tools to Antigravity when your Mac is connected. Other ACP engines need Always offer. Desktop access requires approval.",
                  )}
            </p>
          </div>
          {probe && <ProbeDetails result={probe} />}
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
          {conflict && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onReload}
            >
              {t("Reload configuration")}
            </Button>
          )}
          {remove ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <p className="grow">
                {t("Remove {0} from configured engines?", configuration.label)}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setRemove(false)}
              >
                {t("Cancel")}
              </Button>
              <Button
                type="submit"
                formNoValidate
                variant="destructive"
                size="sm"
              >
                {t("Remove")}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
              {existing && (
                <Button
                  className="mr-auto"
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setRemove(true)}
                >
                  {t("Remove engine")}
                </Button>
              )}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={(event) => {
                  const form = event.currentTarget.form
                  if (form?.reportValidity()) void submit(form, "probe")
                }}
              >
                {t(pending === "probe" ? "Testing…" : "Test connection")}
              </Button>
              <Button type="submit" size="sm">
                {t("Save")}
              </Button>
            </div>
          )}
        </fieldset>
      </form>
    </SidebarDialog>
  )
}

function parseEditorJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause
    return undefined
  }
}
function isEnvironment(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  )
}

function ProbeDetails({ result }: Readonly<{ result: AcpProbeResult }>) {
  const { t } = useTranslation()
  return (
    <section
      aria-label={t("Connection details")}
      className="grid min-w-0 gap-2 break-words rounded-md border border-border p-3 text-xs"
    >
      {result.ok && "protocol" in result ? (
        <p role="status" className="font-medium">
          {t("Connection test succeeded.")} {result.agentInfo.name}{" "}
          {result.agentInfo.version}
        </p>
      ) : result.ok ? (
        <>
          <p role="status" className="font-medium">
            {t("Connection test succeeded.")}
          </p>
          {result.agentInfo && (
            <p>
              {result.agentInfo.title ?? result.agentInfo.name}{" "}
              {result.agentInfo.version}
            </p>
          )}
          <dl className="grid gap-1">
            <dt className="text-muted-foreground">
              {t("ACP protocol version")}
            </dt>
            <dd>{result.protocolVersion}</dd>
            <dt className="text-muted-foreground">
              {t("Authentication methods")}
            </dt>
            <dd>
              {result.authMethods.length ? (
                <ul>
                  {result.authMethods.map((method) => (
                    <li key={method.id}>
                      {method.name} ({method.id})
                      {method.description && <p>{method.description}</p>}
                    </li>
                  ))}
                </ul>
              ) : (
                t("None")
              )}
            </dd>
            <dt className="text-muted-foreground">{t("Agent capabilities")}</dt>
            <dd>
              <pre className="whitespace-pre-wrap break-all">
                {JSON.stringify(result.agentCapabilities, null, 2)}
              </pre>
            </dd>
          </dl>
        </>
      ) : (
        <p role="alert" className="text-destructive">
          {result.error}
        </p>
      )}
      {result.stderr && (
        <div>
          <p className="text-muted-foreground">{t("Standard error")}</p>
          <pre className="whitespace-pre-wrap break-all">{result.stderr}</pre>
        </div>
      )}
    </section>
  )
}
