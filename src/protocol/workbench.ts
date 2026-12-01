import type { ApiSessionSummary, HistoryLocation } from "./application.ts"
import type { EngineSessionActivity } from "./engine.ts"
import type { SessionPresentation } from "./sidebar.ts"

export type WorkbenchExternalSession = SessionPresentation &
  Readonly<{
    id: string
    engineId: string
    workingDirectory: string
    projectId?: string
    createdAt: string
    updatedAt: string
    activity?: EngineSessionActivity
    active?: boolean
    status?: ApiSessionSummary["status"]
  }>

export type WorkbenchSession = ApiSessionSummary | WorkbenchExternalSession
export type WorkbenchListResponse = Readonly<{
  sessions: readonly WorkbenchSession[]
  nextCursor?: string
}>
export type WorkbenchSearchResponse = Readonly<{
  data: readonly Readonly<{
    session: WorkbenchSession
    snippet: string
    location?: HistoryLocation
  }>[]
  nextCursor?: string
  unavailableSessionCount?: number
}>

export function externalWorkbenchSession(
  summary: import("./engine.ts").EngineSessionSummary,
): WorkbenchExternalSession {
  return {
    id: summary.id,
    engineId: summary.engineId,
    workingDirectory: summary.cwd,
    createdAt: new Date(summary.createdAt).toISOString(),
    updatedAt: new Date(summary.updatedAt).toISOString(),
    ...(summary.projectId === undefined
      ? {}
      : { projectId: summary.projectId }),
    ...(summary.title === undefined ? {} : { title: summary.title }),
    ...(summary.activity === undefined
      ? {}
      : {
          activity: summary.activity,
          active: summary.activity.activeTurnId !== undefined,
        }),
  }
}
