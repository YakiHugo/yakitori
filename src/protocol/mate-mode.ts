export type MateWorkMode = "normal" | "super_agent"

export type MateModeState = Readonly<{
  available: boolean
  mode: MateWorkMode
  mateName?: string
}>
