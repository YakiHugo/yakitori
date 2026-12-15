import path from "node:path"
import { loadLocalEnvFile, resolveYakitoriHome } from "../kernel/env-file.ts"

export function hasExplicitUserDataDir(
  argv: readonly string[] = process.argv,
): boolean {
  return argv.some(
    (arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="),
  )
}

// Packaged macOS builds use "~/Library/Application Support/Yakitori" from
// electron-builder productName, which collides with lowercase "yakitori" on
// case-insensitive APFS. Give unpackaged dev runs their own Chromium profile.
export function resolveDevUserDataPath(appDataDirectory: string): string {
  return path.join(appDataDirectory, "yakitori-dev")
}

// Dev loads the checkout .env first so a local YAKITORI_HOME override applies
// uniformly to every subsystem. Packaged builds have no checkout, so they
// resolve YAKITORI_HOME from the process environment and load its .env file.
export function resolveDesktopHome(input: {
  readonly isPackaged: boolean
  readonly appRoot: string
  readonly loadEnvFile?: (filePath: string) => void
  readonly resolveHome?: () => string
}): string {
  const loadEnv = input.loadEnvFile ?? loadLocalEnvFile
  const resolveHome = input.resolveHome ?? resolveYakitoriHome
  if (!input.isPackaged) {
    loadEnv(path.join(input.appRoot, ".env"))
    return path.resolve(input.appRoot, resolveHome())
  }
  const home = resolveHome()
  loadEnv(path.join(home, ".env"))
  return home
}

export function formatStartupError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim()
    if (message.length > 0) return message
  }
  const text = String(error).trim()
  return text.length > 0 ? text : "An unexpected error occurred during startup."
}
