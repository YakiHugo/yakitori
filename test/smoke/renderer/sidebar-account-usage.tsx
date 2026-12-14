import { createRoot } from "react-dom/client"
import { App } from "../../../src/gui/app.tsx"
import { useEngineStore } from "../../../src/gui/store/engine-store.ts"
import { useSessionStore } from "../../../src/gui/store/renderer-stores.ts"
import { setTestRendererState } from "../../support/renderer-state-fixture.ts"
import "../../../src/gui/styles/globals.css"

setTestRendererState({
  apiBase: window.location.origin,
  defaultProvider: "shared-model-group",
  defaultModel: "sample",
  providers: [
    {
      name: "shared-model-group",
      models: [
        { id: "sample", displayName: "Sample", instructionProfileId: "test" },
      ],
    },
  ],
  accounts: [
    { name: "work", displayName: "Work account", models: [] },
    { name: "personal", displayName: "Personal account", models: [] },
    { name: "sandbox", displayName: "Sandbox account", models: [] },
  ],
})

useEngineStore.setState({
  engines: [
    {
      id: "yakitori",
      label: "Yakitori",
      kind: "native",
      available: true,
      capabilities: {
        resume: true,
        load: true,
        list: true,
        fork: true,
        steer: true,
        queue: true,
        subagents: true,
      },
    },
    {
      id: "antigravity",
      label: "Antigravity",
      kind: "acp",
      googleSignIn: true,
      available: true,
      capabilities: {
        resume: true,
        load: true,
        list: true,
        fork: true,
        steer: true,
        queue: true,
        subagents: false,
      },
    },
  ],
})

const root = document.getElementById("app")
if (!root) throw new Error("Missing renderer fixture root")
createRoot(root).render(
  <>
    <App />
    <div className="fixed bottom-4 right-4 z-10 flex gap-2">
      <button
        type="button"
        onClick={() => {
          useEngineStore.setState({ engineId: undefined, snapshot: undefined })
          useSessionStore.setState({ selection: { sessionId: "second-session" } })
        }}
      >
        Open second session
      </button>
      <button
        type="button"
        onClick={() => {
          useEngineStore.setState({
            engineId: "antigravity",
            threadId: "agy-thread",
            snapshot: {
              session: {
                id: "agy-session",
                engineId: "antigravity",
                cwd: "/tmp",
                selectedModel: "gemini-4-neon",
                createdAt: 1,
                updatedAt: 1,
              },
              events: [],
              history: "observed",
              requests: [],
            },
          })
        }}
      >
        Open Antigravity session
      </button>
    </div>
  </>,
)
