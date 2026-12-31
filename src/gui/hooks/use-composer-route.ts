import type { ModelSelection } from "../../protocol/events.ts"
import type { ModelRoutePreview } from "../../protocol/model-routing.ts"
import type { Translate } from "../i18n/messages.ts"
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
      state.promptDraft?.attachments.some(
        (attachment) => attachment.mediaType !== "application/pdf",
      ) ?? false,
  )
  const effectiveModel = resolveEffectiveModel({
    sessionCurrent,
    userPreference,
    defaultProvider,
    defaultModel,
  })
  const preview = useInputRoutePreview(
    enabled ? effectiveModel : undefined,
    requiresImages,
    sessionId,
  )
  return { effectiveModel, preview }
}

export function useInputRoutePreview(
  model: ModelSelection | undefined,
  requiresImages: boolean,
  sessionId: string | undefined,
  completionSeq?: number,
) {
  return useModelRoutePreview(
    model,
    requiresImages ? { inputModalities: ["image"] } : {},
    sessionId,
    completionSeq,
  )?.preview
}

export function nativeRouteError(
  preview: ModelRoutePreview | undefined,
  t: Translate,
) {
  return preview?.available === false
    ? (preview.rejections[0]?.message ??
        t("No connected account can run this model selection."))
    : undefined
}
