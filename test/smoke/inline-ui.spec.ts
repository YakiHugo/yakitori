import { execFile } from "node:child_process"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { promisify } from "node:util"
import { expect, test } from "@playwright/test"
import { build } from "vite"
import { desktopPreloadAssets } from "../../scripts/lib/desktop-preload-assets.ts"
import { createSmokeEnvironment } from "./fixtures.ts"

test("inline views isolate scripts, follow their own transcript and survive a stalled peer", async () => {
  const info = test.info()
  test.skip(process.platform !== "darwin", "Native view experiment for macOS")
  const { root, env, cleanup } = await createSmokeEnvironment()
  const fixture = "test/fixtures/inline-ui"
  try {
    // Build the real transcript/composer with a fixed conversation. No sidecar,
    // credentials, model or installed app is involved.
    await build({
      base: "./",
      publicDir: false,
      logLevel: "error",
      build: {
        outDir: join(root, "gui"),
        sourcemap: false,
        rolldownOptions: { input: resolve(fixture, "host.html") },
      },
    })
    // Isolate this one production desktop service from the rest of the app.
    const desktop = join(root, "desktop")
    await build({
      configFile: false,
      plugins: [desktopPreloadAssets()],
      ssr: { noExternal: true },
      publicDir: false,
      logLevel: "error",
      build: {
        ssr: resolve("src/desktop/visualization.ts"),
        outDir: desktop,
        rolldownOptions: {
          external: ["electron", /^node:/],
          output: { entryFileNames: "[name].mjs", format: "es" },
        },
      },
    })
    await mkdir(info.outputDir, { recursive: true })
    const { stdout } = await promisify(execFile)(
      resolve(
        "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
      ),
      [
        resolve(fixture, "experiment.cjs"),
        join(root, "gui", fixture, "host.html"),
        join(root, "home"),
        info.outputDir,
        desktop,
      ],
      { env, timeout: 40_000, killSignal: "SIGKILL" },
    )
    console.log(stdout)
    expect(stdout).toContain("INLINE_UI:passed")
  } finally {
    await cleanup()
  }
})
