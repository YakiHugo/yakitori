import { useLayoutEffect, useRef, useState } from "react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore, useSidebarStore } from "../store/renderer-stores.ts"
import { sessionTaskError } from "../store/session-state.ts"
import { SidebarDialog } from "./sidebar-surfaces.tsx"
import { Button } from "./ui/button.tsx"

export function ActivityArchiveDialog({
  candidates,
  onClose,
}: Readonly<{ candidates: readonly WorkbenchSession[]; onClose(): void }>) {
  const { t } = useTranslation()
  const changeSidebar = useSidebarStore((state) => state.changeSidebar)
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>()
  const [archiving, setArchiving] = useState(false)
  const targets = candidates.filter(
    (session) => !failures || failures.has(session.id),
  )
  const live = useRef(candidates)
  useLayoutEffect(() => {
    live.current = candidates
    return () => {
      live.current = []
    }
  }, [candidates])

  const archive = async () => {
    setArchiving(true)
    const failed = new Map<string, string>()
    try {
      for (const { id } of targets) {
        // A target can leave the filtered section while an earlier RPC settles.
        const session = live.current.find((entry) => entry.id === id)
        if (!session) continue
        const completed = await changeSidebar(
          { type: "session", sessionId: id, archived: true },
          session,
        )
        if (!completed) {
          failed.set(
            id,
            sessionTaskError(useSessionStore.getState()) ??
              t("Could not archive this chat."),
          )
        }
      }
      if (failed.size === 0) onClose()
      else setFailures(failed)
    } finally {
      setArchiving(false)
    }
  }

  return (
    <SidebarDialog
      title={
        targets.length
          ? t("Archive {0} priority chats?", targets.length)
          : t("Archive chats")
      }
      dismissible={!archiving}
      onClose={onClose}
    >
      {targets.length === 0 ? (
        <p>{t("No matching priority chats remain.")}</p>
      ) : failures ? (
        <div role="alert" className="text-sm">
          <p>{t("These chats could not be archived.")}</p>
          <ul>
            {targets.map((session) => (
              <li key={session.id}>
                {session.title ?? t("Untitled session")} —{" "}
                {failures.get(session.id)}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">
          {t("Recent chats won't be archived.")}
        </p>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" disabled={archiving} onClick={onClose}>
          {targets.length ? t("Cancel") : t("Done")}
        </Button>
        {targets.length > 0 && (
          <Button disabled={archiving} onClick={() => void archive()}>
            {failures ? t("Retry") : t("Archive")}
          </Button>
        )}
      </div>
    </SidebarDialog>
  )
}
