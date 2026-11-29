import type { JsonObject } from "./json.ts"

export type EventMetadata = JsonObject

export type ModelSelection = Readonly<{
  provider: string
  model: string
  effort?: string
  speed?: string
}>
