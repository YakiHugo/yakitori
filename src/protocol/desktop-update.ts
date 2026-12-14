export type DesktopBuildInfo = Readonly<{
  repository: string
  version: string
  commit: string
  dirty: boolean
  builtAt: string
  platform: "darwin"
  arch: "arm64"
}>

/** Source revision that a local update would build. */
export type DesktopUpdateRelease = Readonly<{
  version: string
  commit: string
  dirty: boolean
}>

export type DesktopUpdateState =
  | Readonly<{ phase: "unavailable"; reason: string }>
  | Readonly<{ phase: "idle" | "checking"; current: DesktopBuildInfo }>
  | Readonly<{
      phase: "available" | "building" | "ready" | "installing"
      current: DesktopBuildInfo
      release: DesktopUpdateRelease
    }>
  | Readonly<{
      phase: "error"
      current: DesktopBuildInfo
      release?: DesktopUpdateRelease
      message: string
      retry: "check" | "build" | "install"
    }>

export type DesktopUpdateBridge = Readonly<{
  getState(): Promise<DesktopUpdateState>
  check(): Promise<void>
  build(): Promise<void>
  install(): Promise<void>
  onState(listener: (state: DesktopUpdateState) => void): () => void
}>
