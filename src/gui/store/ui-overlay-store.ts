import { create } from "zustand"

export type SettingsSection =
  | "general"
  | "runtime"
  | "computer"
  | "engines"
  | "notifications"
  | "providers"
  | "subscriptions"
  | "mcp"
  | "weixin"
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
  renameDialogRevision: number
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
  openRenameDialog(): void
  openCommandPanel(kind: "status" | "mcp", sessionId?: string): void
  closeCommandPanel(): void
}
export function createInitialUiOverlayState(): UiOverlayData {
  return {
    settingsSection: undefined,
    providerSettingsPage: { kind: "accounts" },
    modelPickerRevision: 0,
    renameDialogRevision: 0,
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
    openRenameDialog: () =>
      set((state) => ({
        renameDialogRevision: state.renameDialogRevision + 1,
      })),
    openCommandPanel: (kind, ...rest) => {
      const sessionId =
        rest.length > 0 ? rest[0] : options.selectedSessionId()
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
