// Application engine DTOs contain observed history only. Transport session IDs
// belong to the adapter/store and are never exposed to the renderer.
export type EngineCapabilities = Readonly<{
  resume: boolean
  load: boolean
  list: boolean
  fork: boolean
  steer: boolean
  steeringAdvertised?: true
  queue: boolean
  subagents: boolean
  prompt?: EnginePromptCapabilities
}>

export type EngineDescriptor = Readonly<{
  id: string
  label: string
  kind: "native" | "acp"
  available: boolean
  capabilities: EngineCapabilities
}>

export type EngineInheritedContext = Readonly<{
  sourceSessionId: string
  throughSeq: number
  summary: string
}>

export type EngineSessionSummary = Readonly<{
  id: string
  engineId: string
  cwd: string
  title?: string
  projectId?: string
  placement?: "side"
  parentSessionId?: string
  inheritedContext?: EngineInheritedContext
  latestCompletionSeq?: number
  sideActivity?: ApiSideChatSummary
  sideChats?: readonly ApiSideChatSummary[]
  createdAt: number
  updatedAt: number
}>

export type EngineSessionSearchResult = Readonly<{
  matches: readonly Readonly<{
    engineSession: EngineSessionSummary
    snippet: string
  }>[]
  nextOffset?: number
}>

export type EngineEvent =
  | Readonly<{
      type: "turn.status"
      turnId: string
      status:
        | "accepted"
        | "running"
        | "completed"
        | "failed"
        | "cancelled"
        | "disconnected"
      message?: string
      stopReason?: string
    }>
  | Readonly<{
      type: "message.delta"
      turnId: string
      text: string
      channel: "assistant" | "reasoning"
    }>
  | Readonly<{
      type: "permission.requested"
      turnId: string
      requestId: string
      description: string
      toolCall?: Record<string, unknown>
      options: readonly Readonly<{ id: string; label: string; kind?: string }>[]
    }>
  | Readonly<{
      type: "session.update"
      replayed?: boolean
      update: Record<string, unknown>
      turnId?: string
    }>
  | Readonly<{
      type: "input.submitted"
      requestId: string
      turnId: string
      text: string
      content?: InputContent
    }>
  | Readonly<{
      type: "permission.resolved"
      requestId: string
      turnId?: string
      optionId: string
    }>

export type EngineSendResult =
  | Readonly<{
      status: "accepted"
      turnId: string
      inputId?: string
      replayed?: boolean
    }>
  | Readonly<{ status: "rejected"; reason: string }>

export type EngineSessionSnapshot = Readonly<{
  session: EngineSessionSummary
  events: readonly Readonly<{
    seq: number
    event: EngineEvent
    createdAt: number
  }>[]
  history: "observed"
  requests: readonly Readonly<{
    requestId: string
    input: Readonly<{ requestId: string; text: string; content?: InputContent }>
    status: "pending" | "accepted" | "rejected" | "terminal" | "unknown"
    turnId?: string
    reason?: string
  }>[]
}>

export type EngineRpcParams = {
  "engine/list": Record<string, never>
  "engine/inspect": { engineId: string }
  "engineSession/create": {
    engineId: string
    requestId?: string
    cwd?: string
    title?: string
    projectId?: string
  }
  "engineSession/createSideChat": {
    parentSessionId: string
    requestId: string
    throughSeq?: number
  }
  "engineSession/listSideChats": { parentSessionId: string }
  "engineSession/promote": { sessionId: string }
  "engineSession/delete": { sessionId: string }
  "engineSession/list": Record<string, never>
  "engineSession/search": { term: string; offset?: number }
  "engineSession/read": { sessionId: string }
  "engineSession/send": {
    sessionId: string
    requestId: string
    text: string
    content?: InputContent
  }
  "engineSession/cancel": { sessionId: string; turnId: string }
  "engineSession/configure": {
    sessionId: string
    configId: string
    value: string
  }
  "engineSession/respondPermission": {
    sessionId: string
    requestId: string
    optionId: string
    turnId?: string
  }
}

export type EngineRpcResponses = {
  "engine/list": { engines: readonly EngineDescriptor[] }
  "engine/inspect": EngineDescriptor
  "engineSession/create": EngineSessionSnapshot
  "engineSession/createSideChat": EngineSessionSnapshot
  "engineSession/listSideChats": { sessions: readonly EngineSessionSummary[] }
  "engineSession/promote": EngineSessionSnapshot
  "engineSession/delete": { deleted: boolean }
  "engineSession/list": { sessions: readonly EngineSessionSummary[] }
  "engineSession/search": EngineSessionSearchResult
  "engineSession/read": EngineSessionSnapshot
  "engineSession/send": EngineSendResult
  "engineSession/cancel": { status: "requested" | "not_running" }
  "engineSession/configure": boolean
  "engineSession/respondPermission": boolean
}

import type { ApiSideChatSummary } from "./application.ts"
import type { InputContent } from "./user-input.ts"

export type EnginePromptCapabilities = Readonly<{
  image?: true
  embeddedContext?: true
}>
