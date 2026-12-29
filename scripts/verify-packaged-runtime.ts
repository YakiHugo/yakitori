import { execFileSync, spawn } from "node:child_process"
import { access, readdir, readFile } from "node:fs/promises"
import { arch, platform } from "node:os"
import { join, resolve } from "node:path"

if (platform() !== "darwin") {
  throw new Error("Packaged runtime verification currently supports macOS.")
}

const applicationDirectory = resolve(
  "release",
  `mac${arch() === "arm64" ? "-arm64" : ""}`,
  "Yakitori.app",
)
const executable = join(applicationDirectory, "Contents", "MacOS", "Yakitori")
const resourcesDirectory = join(applicationDirectory, "Contents", "Resources")
const packagedFiles = await readdir(resourcesDirectory, {
  recursive: true,
  withFileTypes: true,
})
const sourceMap = packagedFiles.find(
  (file) => file.isFile() && file.name.endsWith(".map"),
)
if (sourceMap !== undefined)
  throw new Error(
    `Debug source maps must stay outside the app: ${join(sourceMap.parentPath, sourceMap.name)}`,
  )
const runtimeDirectory = join(
  applicationDirectory,
  "Contents",
  "Resources",
  "app.asar.unpacked",
  "dist",
  "desktop",
)
await access(executable)
await access(runtimeDirectory)
await access(join(runtimeDirectory, "read-pdf-worker.js"))
await access(join(runtimeDirectory, "script-worker.js"))
await access(join(runtimeDirectory, "usage-scan-worker.js"))
await access(join(runtimeDirectory, "quickjs.wasm"))
await access(join(runtimeDirectory, "visualization-preload.cjs"))
await access(join(runtimeDirectory, "chart.umd.js"))
await access(
  join(
    applicationDirectory,
    "Contents",
    "Resources",
    "computer",
    "Yakitori Computer.app",
    "Contents",
    "MacOS",
    "yakitori-computer",
  ),
)

// An immediate EOF exercises LaunchServices startup and shutdown without opening the microphone.
const speechStatus: unknown = JSON.parse(
  execFileSync(
    join(
      resourcesDirectory,
      "speech",
      "Yakitori Speech.app",
      "Contents/MacOS/yakitori-speech",
    ),
    ["--stdio"],
    {
      input: '{"type":"status"}\n',
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
    },
  ),
)
if (
  !speechStatus ||
  typeof speechStatus !== "object" ||
  !("type" in speechStatus) ||
  speechStatus.type !== "state" ||
  !("state" in speechStatus) ||
  speechStatus.state !== "idle"
)
  throw new Error("Packaged dictation helper did not report an idle state.")

// Check the icon selected by the actual bundle, not just builder configuration.
const infoPlist = join(applicationDirectory, "Contents", "Info.plist")
const iconName = execFileSync(
  "/usr/bin/plutil",
  ["-extract", "CFBundleIconFile", "raw", "-o", "-", infoPlist],
  { encoding: "utf8" },
).trim()
const packagedIcon = await readFile(
  join(applicationDirectory, "Contents", "Resources", iconName),
)
if (!packagedIcon.equals(await readFile("assets/app-icon/icon.icns"))) {
  throw new Error(
    "The packaged app does not contain the approved Yakitori icon.",
  )
}
const notificationAlertStyle = execFileSync(
  "/usr/bin/plutil",
  ["-extract", "NSUserNotificationAlertStyle", "raw", "-o", "-", infoPlist],
  { encoding: "utf8" },
).trim()
if (notificationAlertStyle !== "banner") {
  throw new Error(
    `Expected packaged NSUserNotificationAlertStyle to be banner, got ${notificationAlertStyle}.`,
  )
}
const packagedSound = await readFile(
  join(resourcesDirectory, "yakitori-serve.wav"),
)
if (!packagedSound.equals(await readFile("assets/sounds/yakitori-serve.wav"))) {
  throw new Error("The bundled notification sound differs from the source WAV.")
}

await new Promise<void>((resolve, reject) => {
  const probe = [
    'Promise.all([import("fs-ext"), import("node-pty"), import("sharp"), import("@vscode/ripgrep")])',
    ".then(async ([, pty, sharp, { rgPath }]) => {",
    'const { execFileSync } = await import("node:child_process");',
    'const { mkdtemp, writeFile, rm } = await import("node:fs/promises");',
    'const { tmpdir } = await import("node:os");',
    'const { join } = await import("node:path");',
    'const fixture = await mkdtemp(join(tmpdir(), "yakitori-packaged-search-"));',
    'try { await writeFile(join(fixture, "needle.txt"), "packaged-search-ok\\n");',
    'const result = execFileSync(rgPath, ["--no-config", "--no-heading", "-n", "--", "packaged-search-ok", "needle.txt"], { cwd: fixture, env: { PATH: "" }, encoding: "utf8" });',
    'if (result !== "1:packaged-search-ok\\n") throw new Error("Packaged search failed: " + result);',
    "} finally { await rm(fixture, { recursive: true, force: true }); }",
    'await sharp.default({ create: { width: 16, height: 16, channels: 3, background: "red" } }).resize(8, 8).png().toBuffer();',
    'const { Worker } = await import("node:worker_threads");',
    'const { pathToFileURL } = await import("node:url");',
    'const pdfStream = "BT /F1 18 Tf 30 120 Td (Packaged PDF) Tj ET";',
    'const pdfObjects = ["<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [4 0 R] /Count 1 >>", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 160] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>", "<< /Length " + pdfStream.length + " >>\\nstream\\n" + pdfStream + "\\nendstream"];',
    'let pdf = "%PDF-1.4\\n";',
    'const offsets = pdfObjects.map((body, index) => { const offset = Buffer.byteLength(pdf); pdf += (index + 1) + " 0 obj\\n" + body + "\\nendobj\\n"; return offset; });',
    "const xref = Buffer.byteLength(pdf);",
    'pdf += "xref\\n0 6\\n0000000000 65535 f \\n" + offsets.map((offset) => String(offset).padStart(10, "0") + " 00000 n \\n").join("") + "trailer\\n<< /Size 6 /Root 1 0 R >>\\nstartxref\\n" + xref + "\\n%%EOF\\n";',
    'for (const format of ["text", "image"]) {',
    'const worker = new Worker(pathToFileURL(join(process.cwd(), "read-pdf-worker.js")), { workerData: { bytes: Uint8Array.from(Buffer.from(pdf)), format }, execArgv: [] });',
    "let timer;",
    "try {",
    'const result = await new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error("Packaged PDF worker timed out")), 30000); worker.once("message", resolve); worker.once("error", reject); worker.once("exit", (code) => reject(new Error("Packaged PDF worker exited: " + code))); });',
    'if (!result.ok) throw new Error("Packaged PDF failed: " + result.message);',
    'if (format === "text" && !result.text.includes("Packaged PDF")) throw new Error("Packaged PDF text missing");',
    'if (format === "image") { const image = result.images[0]; if (!image) throw new Error("Packaged PDF image missing"); const stats = await sharp.default(Buffer.from(image.bytes)).stats(); if (stats.channels[0].min >= 100) throw new Error("Packaged PDF rendered a blank page"); }',
    "} finally { clearTimeout(timer); await worker.terminate(); }",
    "}",
    'const wasm = await WebAssembly.compile(await (await import("node:fs/promises")).readFile("quickjs.wasm"));',
    'const script = new Worker(pathToFileURL(join(process.cwd(), "script-worker.js")), { workerData: { code: "return [args.n*2,typeof process,typeof fetch]", argumentsJson: "{\\"n\\":21}", wasm, interrupt: new SharedArrayBuffer(4) }, execArgv: [] });',
    'let scriptTimer; try { const result = await new Promise((resolve, reject) => { scriptTimer = setTimeout(() => reject(new Error("Packaged script VM timed out")), 10000); script.on("message", message => { if (message.type === "done") resolve(JSON.parse(message.outcomeJson)); else if (message.type === "failed") reject(new Error(message.message)); }); script.once("error", reject); script.once("exit", code => reject(new Error("Packaged script VM exited: "+code))); }); if (!result.ok || JSON.stringify(result.value) !== \'[42,"undefined","undefined"]\') throw new Error("Packaged script isolation failed"); } finally { clearTimeout(scriptTimer); await script.terminate(); }',
    "const spawnPty = pty.spawn ?? pty.default?.spawn;",
    'if (spawnPty === undefined) throw new Error("node-pty spawn export missing");',
    'const terminal = spawnPty("/bin/sh", ["-c", "test -t 0 && printf native-runtime-ok"], {',
    'name: "xterm-256color", cols: 80, rows: 24, cwd: process.cwd(),',
    "env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),",
    "});",
    'let output = "";',
    "terminal.onData((chunk) => { output += chunk; });",
    "terminal.onExit(({ exitCode }) => {",
    'if (exitCode === 0 && output.includes("native-runtime-ok")) process.stdout.write("native-runtime-ok\\n");',
    "else { process.stderr.write(output); process.exit(1); }",
    "});",
    "})",
    ".catch((error) => { process.stderr.write(String(error)); process.exit(1); });",
  ].join(" ")
  const child = spawn(executable, ["--input-type=module", "--eval", probe], {
    cwd: runtimeDirectory,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  })
  // Two PDF workers each allow 30s; this safety bound adds 30s for the
  // remaining native probes and kills the probe's process group if stuck.
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, "SIGKILL")
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "ESRCH")
      )
        reject(error)
    }
  }, 90_000)
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk
  })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk
  })
  child.once("error", (error) => {
    clearTimeout(timeout)
    reject(error)
  })
  child.once("close", (code) => {
    clearTimeout(timeout)
    if (timedOut)
      reject(new Error(`Packaged runtime probe timed out after 90s: ${stderr}`))
    else if (code === 0 && stdout === "native-runtime-ok\n") resolve()
    else reject(new Error(`Packaged runtime probe failed (${code}): ${stderr}`))
  })
})
