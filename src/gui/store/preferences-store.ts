import { create } from "zustand"
import {
  type Appearance,
  defaultPreferences,
  type NotificationMode,
  normalizePreferences,
  type Preferences,
  preferencesToToml,
  type SendShortcut,
} from "../../protocol/preferences.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"

function resolveInitialApiBase(): string {
  const location = globalThis.location
  if (!location) return "http://127.0.0.1"
  const queryApi = new URLSearchParams(location.search).get("api")
  return queryApi || location.origin
}

export {
  defaultPreferences,
  normalizePreferences,
  preferencesToToml,
  type Appearance,
  type NotificationMode,
  type Preferences,
  type SendShortcut,
}

export function readInitialPreferences(): Preferences {
  const bootstrap = (
    globalThis as { __YAKITORI_INITIAL_PREFERENCES__?: unknown }
  ).__YAKITORI_INITIAL_PREFERENCES__
  return bootstrap === undefined
    ? defaultPreferences
    : normalizePreferences(bootstrap)
}

type PreferencesPersistence = Readonly<{
  read(apiBase: string): Promise<Preferences>
  write(apiBase: string, preferences: Preferences): Promise<Preferences>
}>

const rpcPersistence: PreferencesPersistence = {
  async read(apiBase) {
    const snapshot = await getAppRpcClient(apiBase).request("config/read", {})
    return normalizePreferences(snapshot.configuration.preferences)
  },
  async write(apiBase, preferences) {
    const snapshot = await getAppRpcClient(apiBase).request("config/write", {
      keyPath: ["preferences"],
      value: preferencesToToml(preferences),
    })
    return normalizePreferences(snapshot.configuration.preferences)
  },
}

let persistence: PreferencesPersistence = rpcPersistence
let activeApiBase = resolveInitialApiBase()
let pendingWrite = Promise.resolve()
let hydrateGeneration = 0

export function setPreferencesPersistenceForTests(
  next?: PreferencesPersistence,
): void {
  persistence = next ?? rpcPersistence
  activeApiBase = resolveInitialApiBase()
  pendingWrite = Promise.resolve()
  hydrateGeneration += 1
}

type PreferencesStore = Preferences & {
  hydratePreferences(apiBase?: string): Promise<Preferences>
  updatePreferences(
    patch: Partial<Preferences>,
    apiBase?: string,
  ): Promise<void>
}

export const usePreferencesStore = create<PreferencesStore>()((set, get) => ({
  ...readInitialPreferences(),
  async hydratePreferences(apiBase = activeApiBase) {
    activeApiBase = apiBase
    const generation = ++hydrateGeneration
    const loaded = await persistence.read(apiBase)
    if (generation === hydrateGeneration) set(loaded)
    return loaded
  },
  updatePreferences(patch, apiBase = activeApiBase) {
    activeApiBase = apiBase
    const run = pendingWrite.then(async () => {
      const current = extractPreferences(get())
      const next = normalizePreferences({ ...current, ...patch })
      // Persist before publishing: a failed write must not claim to be saved.
      const saved = await persistence.write(apiBase, next)
      hydrateGeneration += 1
      set(saved)
    })
    pendingWrite = run.catch(() => {})
    return run
  },
}))

function extractPreferences(state: Preferences): Preferences {
  return {
    language: state.language,
    dictationLanguage: state.dictationLanguage,
    appearance: state.appearance,
    sendShortcut: state.sendShortcut,
    notificationMode: state.notificationMode,
    notificationSound: state.notificationSound,
  }
}
