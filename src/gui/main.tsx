import { createRoot } from "react-dom/client"
import { ComputerPictureHost } from "./components/computer-picture.tsx"
import { applyAppearance } from "./components/preferences-effects.tsx"
import { ensureClientStateSync } from "./store/client-state-store.ts"
import {
  ensurePreferencesSync,
  usePreferencesStore,
} from "./store/preferences-store.ts"
import { App } from "./app.tsx"
import { initializeEngineSessions } from "./store/engine-store.ts"
import { useSessionStore } from "./store/renderer-stores.ts"
import "./styles/globals.css"

applyAppearance(
  usePreferencesStore.getState().appearance,
  window.matchMedia("(prefers-color-scheme: dark)").matches,
)

const root = document.querySelector<HTMLDivElement>("#app")
if (!root) throw new Error("Missing app root.")

if (window.yakitoriDesktop?.platform === "darwin")
  document.documentElement.dataset.desktop = "macos"

const preview = new URLSearchParams(window.location.search).get("mock")
if (import.meta.env.DEV && preview === "transcript") {
  const { seedMockTranscript } = await import("./mock-transcript.ts")
  seedMockTranscript()
} else {
  const apiBase = useSessionStore.getState().apiBase
  const preferencesSync = ensurePreferencesSync(apiBase)
  const clientStateSync = ensureClientStateSync(apiBase)
  await Promise.race([
    Promise.all([
      preferencesSync.ready.catch(() => {}),
      clientStateSync.ready.catch(() => {}),
    ]),
    new Promise<void>((resolve) => setTimeout(resolve, 500)),
  ])
  applyAppearance(
    usePreferencesStore.getState().appearance,
    window.matchMedia("(prefers-color-scheme: dark)").matches,
  )
  void useSessionStore.getState().boot().then(initializeEngineSessions)
}

createRoot(root).render(
  <>
    <App />
    <ComputerPictureHost />
  </>,
)
