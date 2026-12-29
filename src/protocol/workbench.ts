import type {
  ApiSessionSummary,
  ApiSideChatSummary,
  HistoryLocation,
} from "./application.ts"
import type { EngineSessionActivity, EngineSessionSummary } from "./engine.ts"
import type { SessionPresentation } from "./sidebar.ts"

export type WorkbenchExternalSession = SessionPresentation &
  Readonly<{
    id: string
    engineId: string
    workingDirectory: string
    projectId?: string
    createdAt: string
    updatedAt: string
    sidebarAt?: string
    revision?: number
    activity?: EngineSessionActivity
    placement?: EngineSessionSummary["placement"]
    latestCompletionSeq?: number
    sideActivity?: ApiSideChatSummary
    sideChats?: readonly ApiSideChatSummary[]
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
  summary: EngineSessionSummary,
): WorkbenchExternalSession {
  return {
    id: summary.id,
    engineId: summary.engineId,
    workingDirectory: summary.cwd,
    createdAt: new Date(summary.createdAt).toISOString(),
    updatedAt: new Date(summary.updatedAt).toISOString(),
    sidebarAt: new Date(summary.sidebarAt ?? summary.createdAt).toISOString(),
    ...(summary.revision === undefined ? {} : { revision: summary.revision }),
    ...(summary.projectId === undefined
      ? {}
      : { projectId: summary.projectId }),
    ...(summary.title === undefined ? {} : { title: summary.title }),
    ...(summary.placement === undefined
      ? {}
      : { placement: summary.placement }),
    ...(summary.latestCompletionSeq === undefined
      ? {}
      : { latestCompletionSeq: summary.latestCompletionSeq }),
    ...(summary.sideActivity === undefined
      ? {}
      : { sideActivity: summary.sideActivity }),
    ...(summary.sideChats === undefined
      ? {}
      : { sideChats: summary.sideChats }),
    ...(summary.activity === undefined
      ? {}
      : {
          activity: summary.activity,
          active: summary.activity.activeTurnId !== undefined,
        }),
  }
}
