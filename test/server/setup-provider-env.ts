import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vitest"
import { excludedProviderEnvironmentKeys } from "../support/provider-environment.ts"

// Application/sidecar integration tests discover accounts and create credential
// locks even without signing in. Isolate the actual home too, so a developer's
// ChatGPT account is never read or written and child processes inherit the same
// boundary. A unique directory per test file also prevents cross-worker state.
const home = mkdtempSync(join(tmpdir(), "yakitori-test-home-"))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.XDG_CONFIG_HOME = join(home, ".config")
process.env.YAKITORI_HOME = join(home, ".yakitori")
process.env.CODEX_HOME = join(home, ".codex")
process.env.GROK_CREDENTIALS = join(home, ".grok", "auth.json")
afterAll(() => rmSync(home, { recursive: true, force: true }))

for (const key of excludedProviderEnvironmentKeys) delete process.env[key]
