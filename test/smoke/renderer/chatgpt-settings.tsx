import { createRoot } from "react-dom/client"
import { ModelSelector } from "../../../src/gui/components/model-selector.tsx"
import { SettingsPage } from "../../../src/gui/components/settings-page.tsx"
import { useUiOverlayStore } from "../../../src/gui/store/renderer-stores.ts"
import { setTestRendererState } from "../../support/renderer-state-fixture.ts"
import "../../../src/gui/styles/globals.css"

setTestRendererState({
  apiBase: window.location.origin,
  settingsSection: "providers",
  accounts:
    window.location.search === "?grok"
      ? [
          {
            name: "account_grok",
            displayName: "My Grok",
            availability: "available",
            cliSubscription: "grok",
            credentialKind: "oauth",
            models: [],
          },
        ]
      : [],
  providers: [
    {
      name: "chatgpt-personal",
      displayName: "ChatGPT · Personal",
      models: [
        {
          id: "qa-model",
          displayName: "QA model",
          instructionProfileId: "test",
        },
      ],
    },
  ],
  defaultProvider: "chatgpt-personal",
  defaultModel: "qa-model",
})
function RendererFixture() {
  const settings = useUiOverlayStore((state) => state.settingsSection)
  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}>
      {settings ? (
        <SettingsPage />
      ) : (
        <main className="p-8">
          <h1>Conversation</h1>
          <button
            type="button"
            onClick={() =>
              useUiOverlayStore.getState().openSettings("providers")
            }
          >
            Open Providers settings
          </button>
        </main>
      )}
      <footer className="border-t p-4">
        <ModelSelector />
      </footer>
    </div>
  )
}
const root = document.getElementById("app")
if (!root) throw new Error("Missing renderer fixture root")
createRoot(root).render(<RendererFixture />)
