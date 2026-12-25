import { readdirSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import type { Plugin } from "vite"
import { defineConfig } from "vitest/config"

export default defineConfig(({ mode }) => {
  if (mode === "desktop") {
    return {
      // Prompt markdown ships as assets next to the bundle so the runtime
      // reads real files; verify-desktop-prompts guards the copy.
      plugins: [
        desktopPromptAssets(),
        desktopPreloadAsset(),
        scriptWasmAsset(),
      ],
      build: {
        // Node target: resolve node export conditions and skip package.json
        // "browser" field shims (e.g. @anthropic-ai/sdk's node.browser
        // chunks must not land in the Electron main bundle).
        ssr: true,
        lib: {
          entry: {
            main: "src/desktop/main.ts",
            // The sidecar server entry runs under plain Node
            // (ELECTRON_RUN_AS_NODE) in the packaged app.
            server: "src/server/desktop-entry.ts",
            cli: "src/cli/main.ts",
            "read-pdf-worker": "src/runtime/tools/read-pdf-worker.ts",
            "usage-scan-worker": "src/server/usage/adapters/usage-scan-worker.ts",
            "script-worker": "src/runtime/script/worker.ts",
            "update-installer": "src/desktop/update-installer.ts",
          },
          fileName: (_format, entryName) => `${entryName}.js`,
          formats: ["es"],
        },
        outDir: "dist/desktop",
        rolldownOptions: {
          // Native addons and executable packages resolve real files at runtime.
          external: [
            "electron",
            "fs-ext",
            "node-pty",
            "sharp",
            "@vscode/ripgrep",
            /^pdfjs-dist(?:\/|$)/,
            /^@napi-rs\/canvas(?:\/|$)/,
            /^node:/,
          ],
          output: {
            // Keep unchanged dependencies out of app edits. Entry awareness
            // preserves separate main/sidecar/worker dependency sets.
            codeSplitting: {
              groups: [
                {
                  name: "vendor",
                  test: /[/\\]node_modules[/\\]/,
                  tags: ["$initial"],
                  entriesAware: true,
                },
              ],
            },
          },
        },
        sourcemap: "hidden",
      },
      ssr: {
        // SSR builds externalize dependencies by default; the desktop bundle
        // inlines dependencies except the explicit runtime externals above.
        noExternal: true,
      },
      test: {
        include: ["test/**/*.test.ts"],
        restoreMocks: true,
      },
    }
  }

  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        "@": fileURLToPath(new URL("./src/gui", import.meta.url)),
      },
    },
    build: {
      outDir: "dist/gui",
      sourcemap: "hidden",
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: "vendor",
                test: /[/\\]node_modules[/\\]/,
                // Leave diagrams, PDF and other dynamic dependencies lazy.
                tags: ["$initial"],
                entriesAware: true,
              },
            ],
          },
        },
      },
    },
    // No dev-server proxy: the renderer always talks to the API origin
    // directly (the Electron shell appends ?api=<sidecar-url>), so a new
    // route can never silently 404 behind a missing proxy entry.
    test: {
      setupFiles: [
        "test/server/setup-provider-env.ts",
        "test/server/setup-network.ts",
      ],
      // Every test belongs to exactly one lane. Plain TypeScript contracts
      // run without a DOM; renderer events/layout stay in the UI lane.
      projects: [
        {
          extends: true,
          test: {
            name: "contracts",
            environment: "node",
            include: ["test/**/*.test.ts"],
            exclude: ["test/gui/completion-notifications.test.ts"],
          },
        },
        {
          extends: true,
          test: {
            name: "ui",
            environment: "happy-dom",
            include: [
              "test/**/*.test.tsx",
              "test/gui/completion-notifications.test.ts",
            ],
            setupFiles: [
              "test/gui/setup-localstorage.ts",
              "test/gui/setup-app-store.ts",
              "test/gui/setup-animations.ts",
            ],
          },
        },
      ],
      restoreMocks: true,
      // Runtime integration tests poll in-process turn state that finishes
      // in ~100ms locally but can take seconds on CI, where all test workers
      // share a handful of cores. These budgets are safety bounds for a
      // genuinely stuck turn, sized ~10x above the slowest turn and test
      // observed on CI (roughly 1s and 3s); they do not slow down passing
      // runs. The defaults (1s poll, 5s test) were below that CI variance.
      testTimeout: 30_000,
      expect: { poll: { timeout: 10_000 } },
    },
  }
})

function desktopPromptAssets(): Plugin {
  const promptDirectory = fileURLToPath(
    new URL("./src/runtime/prompts", import.meta.url),
  )
  return {
    name: "yakitori-desktop-prompt-assets",
    generateBundle() {
      for (const fileName of readdirSync(promptDirectory)) {
        if (!fileName.endsWith(".md")) continue
        this.emitFile({
          type: "asset",
          fileName: `prompts/${fileName}`,
          source: readFileSync(`${promptDirectory}/${fileName}`),
        })
      }
    },
  }
}

function desktopPreloadAsset(): Plugin {
  const preloadPath = fileURLToPath(
    new URL("./src/desktop/preload.cjs", import.meta.url),
  )
  return {
    name: "yakitori-desktop-preload-asset",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "preload.cjs",
        source: readFileSync(preloadPath),
      })
    },
  }
}

function scriptWasmAsset(): Plugin {
  return {
    name: "yakitori-script-wasm",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "quickjs.wasm",
        source: readFileSync(
          new URL(import.meta.resolve("quickjs-wasi/quickjs.wasm")),
        ),
      })
    },
  }
}
