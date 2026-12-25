import { FileCode2 } from "lucide-react"
import { useEffect, useEffectEvent } from "react"
import { useTranslation } from "../i18n/use-translation.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { Button } from "./ui/button.tsx"

export function ConfigFileButton({
  cwd,
  projectId,
  disabled,
  onSaved,
}: Readonly<{
  cwd?: string | undefined
  projectId?: string | undefined
  disabled?: boolean
  onSaved?(): void
}>) {
  const { t } = useTranslation()
  const refresh = useEffectEvent(() => onSaved?.())
  useEffect(() => {
    const saved = () => refresh()
    window.addEventListener("yakitori:config-file-saved", saved)
    return () => window.removeEventListener("yakitori:config-file-saved", saved)
  }, [])
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-controls="workspace-panel"
      disabled={disabled}
      onClick={() =>
        useWorkspaceStore.getState().openConfigFile(cwd, projectId)
      }
    >
      <FileCode2 />
      {t("Open config.toml")}
    </Button>
  )
}
