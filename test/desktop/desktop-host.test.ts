import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  formatStartupError,
  hasExplicitUserDataDir,
  resolveDesktopHome,
  resolveDevUserDataPath,
} from "../../src/desktop/desktop-host.ts"
import { instructionHome } from "../../src/runtime/instruction-files.ts"

describe("desktop host startup helpers", () => {
  it("detects explicit --user-data-dir flags in both argv forms", () => {
    expect(hasExplicitUserDataDir(["electron", "."])).toBe(false)
    expect(
      hasExplicitUserDataDir(["electron", ".", "--user-data-dir=/tmp/profile"]),
    ).toBe(true)
    expect(
      hasExplicitUserDataDir(["electron", ".", "--user-data-dir", "/tmp/p"]),
    ).toBe(true)
  })

  it("isolates unpackaged dev userData from the packaged Yakitori profile", () => {
    expect(resolveDevUserDataPath("/Users/test/Library/Application Support")).toBe(
      path.join("/Users/test/Library/Application Support", "yakitori-dev"),
    )
  })

  it("loads the checkout .env before resolving YAKITORI_HOME in dev mode", () => {
    const events: string[] = []
    let home = "/Users/test/.yakitori"
    const resolved = resolveDesktopHome({
      isPackaged: false,
      appRoot: "/repo",
      loadEnvFile(filePath) {
        events.push(`load:${filePath}`)
        home = ".yakitori-dev-home"
      },
      resolveHome() {
        events.push(`resolve:${home}`)
        return home
      },
    })
    expect(events).toEqual(["load:/repo/.env", "resolve:.yakitori-dev-home"])
    expect(resolved).toBe(path.resolve("/repo", ".yakitori-dev-home"))
  })

  it("resolves YAKITORI_HOME before loading its .env in packaged mode", () => {
    const events: string[] = []
    const resolved = resolveDesktopHome({
      isPackaged: true,
      appRoot: "/app.asar",
      loadEnvFile(filePath) {
        events.push(`load:${filePath}`)
      },
      resolveHome() {
        events.push("resolve")
        return "/Users/test/.yakitori"
      },
    })
    expect(events).toEqual(["resolve", "load:/Users/test/.yakitori/.env"])
    expect(resolved).toBe("/Users/test/.yakitori")
  })

  it("treats an empty YAKITORI_HOME as unset in instructionHome()", () => {
    const previous = process.env.YAKITORI_HOME
    try {
      process.env.YAKITORI_HOME = ""
      expect(instructionHome()).not.toBe("")
      expect(instructionHome().endsWith(".yakitori")).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.YAKITORI_HOME
      else process.env.YAKITORI_HOME = previous
    }
  })

  it("formats Error and non-Error startup failures cleanly", () => {
    expect(formatStartupError(new Error("Runtime lock held by PID 123"))).toBe(
      "Runtime lock held by PID 123",
    )
    expect(formatStartupError("")).toBe(
      "An unexpected error occurred during startup.",
    )
  })
})
