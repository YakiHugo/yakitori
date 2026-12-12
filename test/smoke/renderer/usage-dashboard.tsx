import { createRoot } from "react-dom/client"
import { PreferencesEffects } from "../../../src/gui/components/preferences-effects.tsx"
import { SettingsPage } from "../../../src/gui/components/settings-page.tsx"
import {
  useSessionStore,
  useUiOverlayStore,
} from "../../../src/gui/store/renderer-stores.ts"
import "../../../src/gui/styles/globals.css"

useSessionStore.setState({ apiBase: window.location.origin })
useUiOverlayStore.getState().openSettings("usage")
const root = document.getElementById("app")
if (!root) throw new Error("Missing renderer fixture root")
createRoot(root).render(
  <div style={{ display: "flex", height: "100dvh" }}>
    <PreferencesEffects />
    <SettingsPage />
  </div>,
)
