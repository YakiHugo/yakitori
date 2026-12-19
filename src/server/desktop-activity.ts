import type { DatabaseSync } from "node:sqlite"
import type { ThreadManager } from "../core/thread-manager.ts"
import type {
  DesktopActivity,
  DesktopTask,
} from "../protocol/desktop-activity.ts"
import {
  defaultPreferences,
  type Preferences,
} from "../protocol/preferences.ts"
import type { PermissionGate } from "../runtime/permission-gate.ts"
import type { ElicitationBroker } from "./user-interactions.ts"

export function desktopActivity(
  db: DatabaseSync,
  manager: ThreadManager,
  permissions: PermissionGate,
  elicitations: ElicitationBroker,
  activeToolCounts: ReadonlyMap<string, number>,
  preferences: Preferences = defaultPreferences,
): DesktopActivity {
  const tasks: DesktopTask[] = manager.activeTurns.map(
    ({ sessionId, turnId }) => {
      // Approvals precede tool admission, while a blocking elicitation is
      // inside a tool. A parallel sibling may still be doing useful work.
      const blocked = elicitations.list(sessionId).length
      const waiting =
        (activeToolCounts.get(sessionId) ?? 0) <= blocked &&
        (blocked > 0 ||
          permissions
            .list(sessionId)
            .some((request) => request.turnId === turnId))
      return { sessionId, turnId, external: false, waiting }
    },
  )
  // An ACP background observation can stay open indefinitely without an active
  // tool. Only foreground prompts, dispatches, tools and approvals count.
  const external = db
    .prepare(`
    SELECT session_id, turn_id,
      EXISTS(SELECT 1 FROM external_activity_permissions p WHERE p.session_id=t.session_id AND p.turn_id=t.turn_id) AS waiting
    FROM external_activity_turns t
    WHERE background=0 OR waiting OR EXISTS(
      SELECT 1 FROM external_activity_tools a WHERE a.session_id=t.session_id AND a.turn_id=t.turn_id)
    UNION ALL
    SELECT session_id, request_id, 0 FROM external_requests r
    WHERE json_valid(data) AND json_extract(data,'$.status')='pending'
      AND NOT EXISTS(SELECT 1 FROM external_activity_turns t WHERE t.session_id=r.session_id AND background=0)
  `)
    .all()
  for (const row of external) {
    const sessionId = String(row.session_id)
    const turnId = String(row.turn_id)
    tasks.push({
      sessionId,
      turnId,
      external: true,
      waiting:
        Boolean(row.waiting) ||
        elicitations.list(sessionId).some((item) => item.turn?.id === turnId),
    })
  }
  const { keepAwake, confirmQuit, quitShortcut, developerTools } = preferences
  return {
    type: "desktop_activity",
    tasks,
    keepAwake,
    confirmQuit,
    quitShortcut,
    developerTools,
  }
}
