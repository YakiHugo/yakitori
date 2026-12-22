import type { ElicitRequest } from "@modelcontextprotocol/client"

export type PendingElicitation = Readonly<{
  requestId: string
  serverName: string
  params: ElicitRequest["params"]
  turn?: Readonly<{ id: string; background: boolean }>
}>

export type AnswerQuestionRequest = Readonly<{
  sessionId: string
  toolCallId: string
  answers: readonly string[]
}>
