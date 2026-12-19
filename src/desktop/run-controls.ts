import {
  app,
  dialog,
  type BrowserWindow,
  type Input,
  powerSaveBlocker,
} from "electron"
import type {
  DesktopActivity,
  PowerState,
  QuitHint,
} from "../protocol/desktop-activity.ts"
import type { QuitShortcut } from "../protocol/preferences.ts"
import type { ServerProcess } from "./server-process.ts"

export function createPowerControl(onChange: (state: PowerState) => void) {
  let id: number | undefined
  let state: PowerState = "idle"
  return {
    get state() {
      return state
    },
    update(activity?: DesktopActivity) {
      const wanted =
        activity?.keepAwake && activity.tasks.some((task) => !task.waiting)
      const previous = state
      try {
        if (!wanted && id !== undefined) {
          powerSaveBlocker.stop(id)
          id = undefined
        }
        if (wanted) id ??= powerSaveBlocker.start("prevent-app-suspension")
        state = id === undefined ? "idle" : "awake"
      } catch (error) {
        console.error("yakitori: power management failed", error)
        state = "unavailable"
      }
      if (state !== previous) onChange(state)
    },
  }
}

// Match t3code's 1.2s hold and 500ms double press. macOS can drop Q-up
// with Command down, so a timer alone must never authorize a hold.
export function quitGesture(
  getMode: () => QuitShortcut,
  hint: (value: QuitHint) => void,
  quit: () => void,
) {
  let started: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let armed = false
  function reset() {
    clearTimeout(timer)
    if (started !== undefined) hint(null)
    started = undefined
    armed = false
  }
  function finish() {
    reset()
    quit()
  }
  function input(event: { preventDefault(): void }, key: Input) {
    const q =
      key.key.toLowerCase() === "q" ||
      (key.code === "KeyQ" &&
        /^\p{L}$/u.test(key.key) &&
        !/^[a-z]$/i.test(key.key))
    const mode = getMode()
    if (key.type === "keyUp") {
      if (mode === "hold" && (q || key.key === "Meta")) {
        if (armed) finish()
        else reset()
      }
      return
    }
    if (key.type !== "keyDown") return
    if (
      !q ||
      !key.meta ||
      key.alt ||
      key.shift ||
      key.control ||
      key.isComposing
    ) {
      if (key.key !== "Meta") reset()
      return
    }
    event.preventDefault()
    const now = performance.now()
    if (mode === "single") {
      if (!key.isAutoRepeat) finish()
    } else if (mode === "double") {
      if (key.isAutoRepeat) return
      if (started !== undefined && now - started <= 500) return finish()
      reset()
      started = now
      hint("double")
      timer = setTimeout(reset, 500)
    } else if (!key.isAutoRepeat) {
      reset()
      started = now
      hint("hold")
      timer = setTimeout(reset, 1800)
    } else if (started !== undefined && now - started >= 1200) {
      if (!armed) hint("release")
      armed = true
      clearTimeout(timer)
      // Debounce trailing repeats before handing focus to another app.
      timer = setTimeout(finish, 600)
    }
  }
  return { input, reset }
}

export function registerQuitGesture(
  window: BrowserWindow,
  mode: () => QuitShortcut,
) {
  const gesture = quitGesture(
    mode,
    (hint) => {
      if (!window.isDestroyed())
        window.webContents.send("yakitori:quit-hint", hint)
    },
    () => app.quit(),
  )
  // Browser panes have their own focused webContents.
  const attach = (_event: Electron.Event, contents: Electron.WebContents) => {
    if (contents.getType() === "browserView")
      contents.on("before-input-event", gesture.input)
  }
  window.webContents.on("before-input-event", gesture.input)
  app.on("web-contents-created", attach)
  window.on("blur", gesture.reset)
  window.on("closed", () => {
    gesture.reset()
    app.off("web-contents-created", attach)
  })
}

export async function checkQuit(
  server: Pick<ServerProcess, "request">,
  chinese: boolean,
  show: () => void,
): Promise<"cancel" | "drain" | DesktopActivity> {
  let confirmed: DesktopActivity | undefined
  for (;;) {
    const response = await server.request({ type: "read_desktop_activity" })
    if (!response.ok || !response.activity)
      throw new Error("Could not read running tasks.")
    const activity = response.activity
    const { tasks, confirmQuit } = activity
    if (!tasks.length && confirmQuit !== "always") return "drain"
    if (confirmQuit === "never") return "drain"
    if (
      confirmed &&
      tasks.every((task) =>
        confirmed?.tasks.some(
          (previous) =>
            task.sessionId === previous.sessionId &&
            task.turnId === previous.turnId,
        ),
      )
    ) {
      return tasks.some((task) => !task.external) ? activity : "drain"
    }
    show()
    const local = tasks.filter((task) => !task.external).length
    const waiting = tasks.filter((task) => task.waiting).length
    const message = tasks.length
      ? chinese
        ? `还有 ${tasks.length} 项任务未完成，仍要退出？`
        : `Quit Yakitori with ${tasks.length} unfinished ${tasks.length === 1 ? "task" : "tasks"}?`
      : chinese
        ? "退出 Yakitori？"
        : "Quit Yakitori?"
    const detail = [
      tasks.length &&
        (chinese
          ? `${tasks.length - waiting} 项正在运行，${waiting} 项等待你操作。`
          : `${tasks.length - waiting} running, ${waiting} waiting for you.`),
      local &&
        (chinese
          ? "将请求停止本机任务。"
          : "Local tasks will be asked to stop."),
      tasks.length > local &&
        (chinese
          ? "外部引擎连接将断开，任务可能仍在运行。"
          : "External engines will disconnect. Their tasks may keep running."),
    ]
      .filter(Boolean)
      .join("\n")
    const result = await dialog.showMessageBox({
      type: tasks.length ? "warning" : "question",
      message,
      detail,
      buttons: chinese
        ? ["取消", local ? "停止本机任务并退出" : "退出 Yakitori"]
        : ["Cancel", local ? "Stop local tasks and quit" : "Quit Yakitori"],
      defaultId: 0,
      cancelId: 0,
    })
    if (result.response !== 1) return "cancel"
    confirmed = activity
  }
}
