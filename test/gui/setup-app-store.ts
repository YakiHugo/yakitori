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
    const { createInitialAppState } = await import(
      "../../src/gui/store/app-store.ts"
    )
    setTestRendererState(createInitialAppState(), true)
    const { clearThreadScopes } = await import(
      "../../src/gui/store/thread-scope-store.ts"
    )
    clearThreadScopes()
  })
}
