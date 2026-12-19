import {
  isQuitConfirmation,
  isQuitShortcut,
  type Preferences,
} from "./preferences.ts"

export type DesktopTask = Readonly<{
  sessionId: string
  turnId: string
  external: boolean
  waiting: boolean
}>

export type DesktopActivity = Pick<
  Preferences,
  "keepAwake" | "confirmQuit" | "quitShortcut" | "developerTools"
> &
  Readonly<{
    type: "desktop_activity"
    tasks: readonly DesktopTask[]
  }>

export function isDesktopActivity(value: unknown): value is DesktopActivity {
  if (!value || typeof value !== "object") return false
  const activity = value as Record<string, unknown>
  return (
    activity.type === "desktop_activity" &&
    typeof activity.keepAwake === "boolean" &&
    typeof activity.developerTools === "boolean" &&
    isQuitConfirmation(activity.confirmQuit) &&
    isQuitShortcut(activity.quitShortcut) &&
    Array.isArray(activity.tasks) &&
    activity.tasks.every(
      (task: unknown) =>
        !!task &&
        typeof task === "object" &&
        "sessionId" in task &&
        typeof task.sessionId === "string" &&
        "turnId" in task &&
        typeof task.turnId === "string" &&
        "external" in task &&
        typeof task.external === "boolean" &&
        "waiting" in task &&
        typeof task.waiting === "boolean",
    )
  )
}

export type PowerState = "awake" | "idle" | "unavailable"
export type QuitHint = "hold" | "double" | "release" | null
export type DesktopRunControls = Readonly<{
  powerState(): Promise<PowerState>
  onPowerState(listener: (state: PowerState) => void): () => void
  onQuitHint(listener: (hint: QuitHint) => void): () => void
}>
