import { existsSync } from "node:fs"
import { join } from "node:path"
import { loadLocalEnvFile, resolveYakitoriHome } from "../kernel/env-file.ts"
import { runYakitoriServerProcess } from "./server-process.ts"

loadLocalEnvFile(".env")

const host = process.env.HOST ?? "127.0.0.1"
const port = Number(process.env.PORT ?? 4141)
const rootDir = resolveYakitoriHome()
const guiStaticDir = resolveGuiStaticDir()

await runYakitoriServerProcess({
  host,
  port,
  desktopBrowserIpc: process.env.YAKITORI_DESKTOP_BROWSER === "1",
  desktopControlIpc:
    process.env.YAKITORI_DESKTOP_BROWSER === "1" ||
    process.env.YAKITORI_DESKTOP_IPC === "1",
  owner: process.env.YAKITORI_DESKTOP_BROWSER === "1" ? "desktop" : "serve",
  application: {
    rootDir,
    ...(process.env.YAKITORI_GUI_ORIGIN === undefined
      ? {}
      : {
          allowedOrigins: [process.env.YAKITORI_GUI_ORIGIN],
          attachmentUploadOrigins: [process.env.YAKITORI_GUI_ORIGIN],
        }),
    ...(process.env.YAKITORI_ASSET_BASE_URL === undefined
      ? {}
      : { assetBaseUrl: process.env.YAKITORI_ASSET_BASE_URL }),
    ...(guiStaticDir === undefined ? {} : { guiStaticDir }),
  },
  onListening(listeningUrl, application) {
    console.log(`Yakitori server listening on ${listeningUrl}`)
    // Machine-readable line for parent processes (Electron sidecar spawn).
    console.log(`yakitori-listening ${listeningUrl}`)
    console.log(
      `workspace=${application.workspace} mate=${application.activeMate.mateId} revision=${application.activeMate.mateRevisionId}`,
    )
  },
})

// The built GUI is served only when it exists, so `pnpm dev:server` with the
// vite dev server keeps working when dist/gui has not been built.
function resolveGuiStaticDir(): string | undefined {
  const configured = process.env.YAKITORI_GUI_DIR
  if (configured !== undefined) return configured
  const built = join(process.cwd(), "dist", "gui")
  return existsSync(built) ? built : undefined
}
