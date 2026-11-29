import { beforeEach } from "vitest"

if (typeof window !== "undefined") {
  beforeEach(async () => {
    const { inputRecoveryMemory } = await import(
      "../../src/gui/input-recovery-memory.ts"
    )
    inputRecoveryMemory.clear()
    const { setTestRendererState } = await import(
      "../support/renderer-state-fixture.ts"
    )
    const { createInitialSessionState } = await import(
      "../../src/gui/store/session-state.ts"
    )
    setTestRendererState(createInitialSessionState(), true)
    const { clearThreadScopes } = await import(
      "../../src/gui/store/thread-scope-store.ts"
    )
    clearThreadScopes()
  })
}
