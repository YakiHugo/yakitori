import { useProvidersStore, useSessionStore } from "../store/renderer-stores.ts"
import { resolveEffectiveModel } from "../store/session-state.ts"
import { useModelRoutePreview } from "./use-model-route-preview.ts"

export type ComposerRoute = ReturnType<typeof useComposerRoute>

export function useComposerRoute(enabled = true) {
  const sessionId = useSessionStore((state) => state.selection.sessionId)
  const sessionCurrent = useSessionStore((state) =>
    sessionId === undefined
      ? state.draftModelSelection
      : state.modelSelections[sessionId],
  )
  const userPreference = useProvidersStore((state) => state.userPreference)
  const defaultProvider = useProvidersStore((state) => state.defaultProvider)
  const defaultModel = useProvidersStore((state) => state.defaultModel)
  const requiresImages = useSessionStore(
    (state) =>
      state.promptDraft?.attachments.some((attachment) =>
        attachment.mediaType.startsWith("image/"),
      ) ?? false,
  )
  const effectiveModel = resolveEffectiveModel({
    sessionCurrent,
    userPreference,
    defaultProvider,
    defaultModel,
  })
  const result = useModelRoutePreview(
    enabled ? effectiveModel : undefined,
    requiresImages ? { inputModalities: ["image"] } : {},
    sessionId,
  )
  return { effectiveModel, preview: result?.preview }
}
