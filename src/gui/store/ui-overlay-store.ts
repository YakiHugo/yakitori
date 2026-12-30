import { create } from "zustand"

export type SettingsSection =
  | "general"
  | "runtime"
  | "engines"
  | "notifications"
  | "providers"
  | "subscriptions"
  | "mcp"
  | "usage"
  | "traffic"

export type ProviderSettingsPage =
  | Readonly<{ kind: "accounts" | "catalog" }>
  | Readonly<{
      kind: "account"
      accountKind: "configured" | "chatgpt"
      accountId: string
      modelId?: string
    }>

type UiOverlayData = {
  // The settings page replaces the main conversation area while set.
  settingsSection: SettingsSection | undefined
  providerSettingsPage: ProviderSettingsPage
  modelPickerRevision: number
  sessionRenameRevision: number
  commandPanel:
    | Readonly<{
        sessionId?: string
        kind: "status" | "mcp"
      }>
    | undefined
}
export type UiOverlayStore = UiOverlayData & {
  openSettings(section?: SettingsSection): void
  closeSettings(): void
  setProviderSettingsPage(page: ProviderSettingsPage): void
  openModelPicker(): void
  startSessionRename(): void
  openCommandPanel(kind: "status" | "mcp"): void
  closeCommandPanel(): void
}
export function createInitialUiOverlayState(): UiOverlayData {
  return {
    settingsSection: undefined,
    providerSettingsPage: { kind: "accounts" },
    modelPickerRevision: 0,
    sessionRenameRevision: 0,
    commandPanel: undefined,
  }
}
export function createUiOverlayStore(options: {
  selectedSessionId(): string | undefined
  opened(section: SettingsSection): void
}) {
  return create<UiOverlayStore>()((set) => ({
    ...createInitialUiOverlayState(),

    openSettings: (section = "general") => {
      set({
        settingsSection: section,
        providerSettingsPage: { kind: "accounts" },
      })
      options.opened(section)
    },
    closeSettings: () => set({ settingsSection: undefined }),
    setProviderSettingsPage: (page) =>
      set({ settingsSection: "providers", providerSettingsPage: page }),
    openModelPicker: () =>
      set((state) => ({
        modelPickerRevision: state.modelPickerRevision + 1,
      })),
    startSessionRename: () =>
      set((state) => ({
        sessionRenameRevision: state.sessionRenameRevision + 1,
      })),
    openCommandPanel: (kind) => {
      const sessionId = options.selectedSessionId()
      set({
        commandPanel: {
          ...(sessionId === undefined ? {} : { sessionId }),
          kind,
        },
      })
    },
    closeCommandPanel: () => set({ commandPanel: undefined }),
  }))
}
