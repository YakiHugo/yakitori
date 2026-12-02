import { copyFile, mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { capture, runBuild } from "./lib/build-process.ts"

const kind = process.argv[2]
if (kind !== "computer" && kind !== "speech")
  throw new Error("Expected native helper name: computer or speech.")
if (process.platform !== "darwin") {
  console.log(`Skipping the macOS ${kind} helper on this platform.`)
  process.exit(0)
}

const args = [
  "--package-path",
  `native/${kind}`,
  "--scratch-path",
  resolve("build", kind),
  "-c",
  "release",
]
await runBuild("swift", ["build", ...args])
const { stdout } = await capture("swift", ["build", ...args, "--show-bin-path"])
const bundle = resolve(
  "dist/native",
  kind === "speech" ? "Yakitori Speech.app" : "Yakitori Computer.app",
)
const contents = join(bundle, "Contents")
const executable = `yakitori-${kind}`
await mkdir(join(contents, "MacOS"), { recursive: true })
await copyFile(
  join(stdout.trim(), executable),
  join(contents, "MacOS", executable),
)
await copyFile(`native/${kind}/Info.plist`, join(contents, "Info.plist"))
await runBuild("/usr/bin/codesign", [
  "--force",
  "--sign",
  process.env.YAKITORI_CODESIGN_IDENTITY ??
    (process.env.CI === "true" ? "-" : "Yakitori Local Development"),
  "--identifier",
  `com.yakitori.${kind}`,
  bundle,
])
