import { copyFile, mkdir, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { resolveLocalSigningIdentity } from "../src/desktop/app-signing.ts"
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
if (kind === "computer") {
  const manifest = await capture(join(stdout.trim(), executable), [
    "--mcp-manifest",
  ])
  const resources = join(contents, "Resources")
  await mkdir(resources, { recursive: true })
  await writeFile(join(resources, "mcp-tools.json"), manifest.stdout)
}
const signing = await resolveLocalSigningIdentity()
await runBuild("/usr/bin/codesign", [
  "--force",
  "--sign",
  signing.argument,
  "--timestamp=none",
  "--identifier",
  `com.yakitori.${kind}`,
  bundle,
])
