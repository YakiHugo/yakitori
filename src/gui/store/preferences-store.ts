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
let hydrated = false

type PreferencesSync = {
  readonly apiBase: string
  readonly stopSubscription: () => void
  initialRead: Promise<Preferences> | undefined
  refs: number
}
let activeSync: PreferencesSync | undefined

export function setPreferencesPersistenceForTests(
  next?: PreferencesPersistence,
): void {
  activeSync?.stopSubscription()
  activeSync = undefined
  persistence = next ?? rpcPersistence
  activeApiBase = resolveInitialApiBase()
  pendingWrite = Promise.resolve()
  hydrateGeneration += 1
  hydrated = false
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
    if (generation === hydrateGeneration) {
      hydrated = true
      set(loaded)
    }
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
    dictationBackend: state.dictationBackend,
    dictationLocalModel: state.dictationLocalModel,
    dictationProviderTarget: state.dictationProviderTarget,
    dictationCustomEndpoint: state.dictationCustomEndpoint,
    dictationCustomModel: state.dictationCustomModel,
    dictationCleanup: state.dictationCleanup,
    dictationCleanupModel: state.dictationCleanupModel,
    dictationDictionary: state.dictationDictionary,
    appearance: state.appearance,
    sendShortcut: state.sendShortcut,
    developerTools: state.developerTools,
    notificationMode: state.notificationMode,
    notificationReplies: state.notificationReplies,
    notificationRequests: state.notificationRequests,
    notificationFailures: state.notificationFailures,
    notificationPreviews: state.notificationPreviews,
    notificationSound: state.notificationSound,
    dockBadge: state.dockBadge,
    dockBounce: state.dockBounce,
    keepAwake: state.keepAwake,
    confirmQuit: state.confirmQuit,
    quitShortcut: state.quitShortcut,
    confirmDelete: state.confirmDelete,
    confirmArchive: state.confirmArchive,
    computerPictureSize: state.computerPictureSize,
    computerRecordingPointer: state.computerRecordingPointer,
  }
}

export function ensurePreferencesSync(apiBase: string): Readonly<{
  ready: Promise<Preferences>
  stop(): void
}> {
  let sync: PreferencesSync
  let ready: Promise<Preferences>
  const runHydrate = () =>
    usePreferencesStore.getState().hydratePreferences(apiBase)
  if (activeSync?.apiBase === apiBase) {
    sync = activeSync
    sync.refs += 1
    if (sync.initialRead !== undefined) {
      ready = sync.initialRead
    } else if (!hydrated) {
      const read = runHydrate()
      sync.initialRead = read
      void read.then(
        () => {
          if (sync.initialRead === read) sync.initialRead = undefined
        },
        () => {
          if (sync.initialRead === read) sync.initialRead = undefined
        },
      )
      ready = read
    } else {
      ready = Promise.resolve(
        extractPreferences(usePreferencesStore.getState()),
      )
    }
  } else {
    activeSync?.stopSubscription()
    activeApiBase = apiBase
    hydrated = false
    const client = getAppRpcClient(apiBase)
    const stopSubscription =
      client.subscribeToConfigChanges?.(() => {
        void usePreferencesStore
          .getState()
          .hydratePreferences(apiBase)
          .catch(() => {})
      }) ?? (() => {})
    const read = runHydrate()
    sync = {
      apiBase,
      stopSubscription,
      initialRead: read,
      refs: 1,
    }
    activeSync = sync
    void read.then(
      () => {
        if (sync.initialRead === read) sync.initialRead = undefined
      },
      () => {
        if (sync.initialRead === read) sync.initialRead = undefined
      },
    )
    ready = read
  }
  let stopped = false
  return {
    ready,
    stop() {
      if (stopped) return
      stopped = true
      sync.refs = Math.max(0, sync.refs - 1)
      if (sync.refs === 0 && activeSync === sync) {
        activeSync = undefined
        sync.stopSubscription()
      }
    },
  }
}

export function startPreferencesSync(apiBase: string): () => void {
  return ensurePreferencesSync(apiBase).stop
}
