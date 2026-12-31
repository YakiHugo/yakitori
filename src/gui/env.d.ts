/// <reference types="vite/client" />

type YakitoriDesktopBridge = {
  platform: string
  runControls?: import("../protocol/desktop-activity.ts").DesktopRunControls
  setLocale?(locale: import("./i18n/locale.ts").Locale): void
  setAppearance?(
    appearance: "system" | "light" | "dark",
    resolvedDark: boolean,
  ): void
  dock?: import("../protocol/completion-notifications.ts").DockAttentionBridge
  computer?: {
    openPrivacySettings(
      permission: "accessibility" | "screenRecording",
    ): Promise<void>
    revealHelper(): Promise<void>
  }
  voice?: import("../protocol/voice-dictation.ts").VoiceDictationBridge
  updates: import("../protocol/desktop-update.ts").DesktopUpdateBridge
  focusWindow(): Promise<void>
  notifications: import("../protocol/completion-notifications.ts").CompletionNotificationBridge
  writeClipboardText(text: string): Promise<void>
  writeClipboardImage?(data: Uint8Array): Promise<void>
  browser: import("../protocol/workspace-browser.ts").WorkspaceBrowserBridge
  visualization?: import("../protocol/visualization.ts").VisualizationBridge
  pickProjectFolder(): Promise<string | null>
  pickAttachments(): Promise<Readonly<{ selectionId: string }> | undefined>
  importPickedAttachments(
    input: Readonly<{
      sessionId?: string
      selectionId: string
    }>,
  ): Promise<readonly import("../protocol/asset-types.ts").AttachmentFile[]>
  discardPickedAttachments(
    input: Readonly<{
      selectionId: string
    }>,
  ): Promise<void>
  importAttachmentFiles(
    input: Readonly<{
      sessionId?: string
      files: readonly File[]
    }>,
  ): Promise<readonly import("../protocol/asset-types.ts").AttachmentFile[]>
  discardDraftAttachments(
    input: readonly import("../protocol/asset-types.ts").AttachmentFile[],
  ): Promise<void>
  openFile(input: {
    readonly path: string
    readonly line?: number
    readonly workspaceRoot?: string
  }): Promise<void>
  previewFile?(
    input: Readonly<{ workspaceRoot: string; path: string }>,
  ): Promise<void>
  openUrl(input: { readonly url: string }): Promise<void>
}

interface Window {
  readonly documentPictureInPicture?: {
    requestWindow(options: {
      width: number
      height: number
      preferInitialWindowPlacement: boolean
    }): Promise<Window>
  }
  readonly yakitoriDesktop?: YakitoriDesktopBridge
  readonly __YAKITORI_INITIAL_PREFERENCES__?: unknown
}
