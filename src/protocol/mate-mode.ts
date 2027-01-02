export type MateWorkMode = "normal" | "super_agent"

export type MateModeState = Readonly<{
  available: boolean
  mode: MateWorkMode
  mateName?: string
}>

export type MateDirectory = Readonly<{
  defaultMateId: string
  mates: readonly Readonly<{ id: string; name: string; role: string }>[]
  conversations: readonly Readonly<{
    sessionId: string
    mateId: string
    title?: string
    mode: MateWorkMode
    running: number
  }>[]
}>

export type MateTaskPage = Readonly<{
  tasks: readonly Readonly<{
    taskId: string
    title: string
    threadId: string
    engineId?: string
    status:
      | "running"
      | "completed"
      | "failed"
      | "interrupted"
      | "delivery_incomplete"
      | "not_found"
    completionReason: "truncated" | "refused" | null
    accepted: boolean
  }>[]
  nextBefore?: number
}>
