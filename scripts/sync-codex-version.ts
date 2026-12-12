import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

import {
  latestCodexVersion,
  newerCodexVersion,
} from "../src/runtime/providers/codex-client-version.ts"
import bundled from "../src/runtime/providers/codex-client-version.json" with {
  type: "json",
}

if (import.meta.main) {
  const version = await latestCodexVersion()
  if (!version) throw new Error("Could not resolve a stable Codex release.")
  const clientVersion = newerCodexVersion(bundled.clientVersion, version)
  const target = fileURLToPath(
    new URL(
      "../src/runtime/providers/codex-client-version.json",
      import.meta.url,
    ),
  )
  const contents = `${JSON.stringify({ clientVersion }, null, 2)}\n`
  if ((await readFile(target, "utf8")) === contents) {
    console.log(`Codex catalog client version is already ${clientVersion}.`)
  } else {
    const temporary = `${target}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, contents)
      await rename(temporary, target)
    } finally {
      await rm(temporary, { force: true })
    }
    console.log(`Updated Codex catalog client version to ${clientVersion}.`)
  }
}
