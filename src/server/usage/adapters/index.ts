import { antigravityAdapter } from "./antigravity.ts"
import { claudeCodeAdapter } from "./claude-code.ts"
import { codexAdapter } from "./codex.ts"
import { geminiCliAdapter } from "./gemini-cli.ts"
import { openCodeAdapter } from "./opencode.ts"

export const externalAdapters = {
  "claude-code": claudeCodeAdapter,
  codex: codexAdapter,
  opencode: openCodeAdapter,
  antigravity: antigravityAdapter,
  "gemini-cli": geminiCliAdapter,
}
