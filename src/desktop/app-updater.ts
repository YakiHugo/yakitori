import { mkdir, mkdtemp, realpath } from "node:fs/promises"
import path from "node:path"
import type {
  DesktopBuildInfo,
  DesktopUpdateState,
} from "../protocol/desktop-update.ts"
import { markUpdateOwner, removeUpdateDirectory } from "./update-filesystem.ts"
import type { LocalDesktopUpdate } from "./update-local.ts"

export type DesktopUpdateSource = (
  signal: AbortSignal,
) => Promise<LocalDesktopUpdate | undefined>

export class AppUpdater {
  private state: DesktopUpdateState
  private available: LocalDesktopUpdate | undefined
  private prepared: { directory: string; appPath: string } | undefined
  private operation: Promise<void> | undefined
  private activeAbort: AbortController | undefined
  private disposed = false
  private installerOwnsStage = false

  constructor(
    private readonly options: Readonly<{
      current: DesktopBuildInfo
      updatesDirectory: string
      /** Resolves the source revision to build, or undefined when current. */
      source: DesktopUpdateSource
      onState(state: DesktopUpdateState): void
      install(prepared: { directory: string; appPath: string }): Promise<void>
      previousInstallationError?: string
    }>,
  ) {
    this.state =
      options.previousInstallationError === undefined
        ? { phase: "idle", current: options.current }
        : {
            phase: "error",
            current: options.current,
            message: options.previousInstallationError,
            retry: "check",
          }
  }

  getState(): DesktopUpdateState {
    return this.state
  }

  private publish(state: DesktopUpdateState): void {
    this.state = state
    if (!this.disposed) this.options.onState(state)
  }

  private publishAvailable(checkedAt?: string): void {
    this.publish(
      this.available === undefined
        ? {
            phase: "idle",
            current: this.options.current,
            ...(checkedAt === undefined ? {} : { checkedAt }),
          }
        : {
            phase: "available",
            current: this.options.current,
            release: this.available.release,
          },
    )
  }

  private fail(error: unknown, retry: "check" | "build" | "install"): void {
    console.error("yakitori: application update failed", error)
    this.publish({
      phase: "error",
      current: this.options.current,
      ...(this.available === undefined
        ? {}
        : { release: this.available.release }),
      message: error instanceof Error ? error.message : String(error),
      retry,
    })
  }

  check(): Promise<void> {
    if (this.disposed || this.prepared !== undefined) return Promise.resolve()
    if (this.operation !== undefined) return this.operation
    this.operation = this.checkAvailable().finally(() => {
      this.operation = undefined
    })
    return this.operation
  }

  private async checkAvailable(): Promise<void> {
    this.publish({ phase: "checking", current: this.options.current })
    const controller = new AbortController()
    this.activeAbort = controller
    try {
      this.available = await this.options.source(controller.signal)
      this.publishAvailable(new Date().toISOString())
    } catch (error) {
      if (!this.disposed) this.fail(error, "check")
    } finally {
      this.activeAbort = undefined
    }
  }

  build(): Promise<void> {
    if (this.disposed || this.prepared !== undefined) return Promise.resolve()
    if (this.operation !== undefined) return this.operation
    if (this.available === undefined)
      return Promise.reject(new Error("Check for an update before building."))
    this.operation = this.buildAvailable().finally(() => {
      this.operation = undefined
    })
    return this.operation
  }

  private async buildAvailable(): Promise<void> {
    let directory: string | undefined
    const controller = new AbortController()
    this.activeAbort = controller
    try {
      // The source can move after discovery. Build what exists on this
      // explicit click, and fall back to idle if it is now current.
      this.available = await this.options.source(controller.signal)
      const available = this.available
      if (available === undefined) {
        this.publishAvailable(new Date().toISOString())
        return
      }
      this.publish({
        phase: "building",
        current: this.options.current,
        release: available.release,
      })
      await mkdir(this.options.updatesDirectory, { recursive: true })
      directory = await realpath(
        await mkdtemp(path.join(this.options.updatesDirectory, "build-")),
      )
      await markUpdateOwner(directory)
      const prepared = await available.prepare(directory, controller.signal)
      if (this.disposed) {
        await removeUpdateDirectory(directory)
        return
      }
      this.prepared = { directory, appPath: prepared.appPath }
      this.publish({
        phase: "ready",
        current: this.options.current,
        release: available.release,
      })
    } catch (error) {
      if (directory !== undefined) await removeUpdateDirectory(directory)
      if (!this.disposed) this.fail(error, "build")
    } finally {
      this.activeAbort = undefined
    }
  }

  install(): Promise<void> {
    if (this.disposed || this.installerOwnsStage) return Promise.resolve()
    if (this.operation !== undefined) return this.operation
    const prepared = this.prepared
    const available = this.available
    if (prepared === undefined || available === undefined)
      return Promise.reject(new Error("The update is not ready to install."))
    this.operation = (async () => {
      this.publish({
        phase: "installing",
        current: this.options.current,
        release: available.release,
      })
      try {
        await this.options.install(prepared)
        this.installerOwnsStage = true
      } catch (error) {
        this.fail(error, "install")
      }
    })().finally(() => {
      this.operation = undefined
    })
    return this.operation
  }

  async waitForInstaller(): Promise<void> {
    if (this.state.phase === "installing") await this.operation
  }

  cancelInstallation(): void {
    if (this.prepared === undefined || this.available === undefined) return
    this.installerOwnsStage = false
    this.publish({
      phase: "ready",
      current: this.options.current,
      release: this.available.release,
    })
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.activeAbort?.abort()
    await this.operation
    if (this.prepared !== undefined && !this.installerOwnsStage)
      await removeUpdateDirectory(this.prepared.directory)
  }
}
