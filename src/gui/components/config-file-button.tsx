import { FileCode2 } from "lucide-react"
import { useState } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { openFileTarget } from "../lib/open-resource.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import { Button } from "./ui/button.tsx"

export function ConfigFileButton({
  path,
  root,
  disabled,
}: Readonly<{
  path?: string | undefined
  root?: string | undefined
  disabled?: boolean
}>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((s) => s.apiBase)
  const [error, setError] = useState("")
  const [copied, setCopied] = useState(false)

  async function open() {
    setError("")
    setCopied(false)
    try {
      const file =
        path ??
        (await getAppRpcClient(apiBase).request("config/read", {})).layers.find(
          (layer) => layer.source === "user",
        )?.path
      if (!file) throw new Error(t("User configuration file is unavailable."))
      await openFileTarget(
        { kind: "file", path: file },
        root ?? file.replace(/[/\\][^/\\]+$/, ""),
      )
      if (!window.yakitoriDesktop) setCopied(true)
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message.includes("ENOENT")
          ? t("This file will be created when you save a setting.")
          : cause instanceof Error
            ? cause.message
            : t("Could not open configuration."),
      )
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      {error && <span role="alert">{error}</span>}
      {copied && <span role="status">{t("Configuration path copied.")}</span>}
      <Button
        variant="outline"
        size="sm"
        disabled={disabled}
        onClick={() => void open()}
        onBlur={() => {
          setCopied(false)
          setError("")
        }}
      >
        <FileCode2 />
        {window.yakitoriDesktop
          ? t("Open config.toml")
          : t("Copy config.toml path")}
      </Button>
    </div>
  )
}
