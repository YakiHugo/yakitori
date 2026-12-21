import { useSyncExternalStore } from "react"
import type { EngineDescriptor } from "../../protocol/engine.ts"
import {
  getClientState,
  removeClientState,
  setClientState,
  subscribeClientState,
} from "../store/client-state-store.ts"

export const maxWelcomeEngines = 5
const welcomeEnginesKey = "welcomeEngineIds"

function readWelcomeEngines() {
  return getClientState(welcomeEnginesKey)
}

function parseIds(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return
  try {
    const ids: unknown = JSON.parse(raw)
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string"))
      return ids
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
}

export function useWelcomeEngines(engines: readonly EngineDescriptor[]) {
  const raw = useSyncExternalStore(subscribeClientState, readWelcomeEngines)
  const ids = parseIds(raw)
  const available = engines.filter((engine) => engine.available)
  const favorites = (
    ids ? available.filter((engine) => ids.includes(engine.id)) : available
  ).slice(0, maxWelcomeEngines)
  return { available, favorites, customized: ids !== undefined }
}

export function saveWelcomeEngines(ids: readonly string[] | undefined) {
  if (ids === undefined) removeClientState(welcomeEnginesKey)
  else setClientState(welcomeEnginesKey, JSON.stringify(ids))
}
