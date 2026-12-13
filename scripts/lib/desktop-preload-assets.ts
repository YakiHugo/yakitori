import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"

// The standalone distribution includes @kurkle/color. Ship both MIT notices
// with it and exclude the external source-map reference from the inline script.
function chartSource(): string {
  const entry = import.meta.resolve("chart.js")
  const color = createRequire(entry).resolve("@kurkle/color")
  const license = (path: string) =>
    readFileSync(join(dirname(path), "../LICENSE.md"), "utf8")
  const source = readFileSync(new URL("./chart.umd.js", entry), "utf8").replace(
    /^\/\/# sourceMappingURL=.*$/m,
    "",
  )
  const inline = `/*!\n${license(fileURLToPath(entry))}\n${license(color)}\n*/\n${source}`
  if (/<\/script/iu.test(inline)) throw new Error("Chart.js cannot be inlined.")
  return inline
}

export function desktopPreloadAssets(): Plugin {
  return {
    name: "yakitori-desktop-preload-assets",
    generateBundle() {
      for (const fileName of ["preload.cjs", "visualization-preload.cjs"]) {
        this.emitFile({
          type: "asset",
          fileName,
          source: readFileSync(
            new URL(`../../src/desktop/${fileName}`, import.meta.url),
          ),
        })
      }
      this.emitFile({
        type: "asset",
        fileName: "chart.umd.js",
        source: chartSource(),
      })
    },
  }
}
