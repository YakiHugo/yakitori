import { join } from "node:path"
import {
  createRolloutAssets,
  type RolloutAssetStore,
} from "../core/rollout-assets.ts"
import { readPdf } from "../runtime/tools/read-pdf.ts"
import type { ThreadStore } from "../core/thread-store.ts"
import {
  type AttachmentUploads,
  createAttachmentUploads,
} from "./attachment-uploads.ts"
import type { EngineRegistry } from "./engine-registry.ts"

export async function createAssetLeaseCoordinator(
  threadStore: RolloutAssetStore & Pick<ThreadStore, "readThreadMetadata">,
  engineRegistry: EngineRegistry,
  sessionStoreRoot: string,
  allowedOrigins: readonly string[] | undefined,
) {
  // Observed sessions own attachment files through their SQLite identities,
  // so restore their leases before the native store collects orphan files.
  const engineAssetOwners = new Map<string, () => void>()
  for (const id of engineRegistry.assetOwners())
    engineAssetOwners.set(id, threadStore.retainEphemeralRolloutAssets(id))
  await threadStore.initialize()
  const draftAssetOwners = new Map<string, () => void>()
  let attachmentUploads: AttachmentUploads | undefined
  const releaseDraftRolloutAssets = (rolloutIds: readonly string[]) => {
    attachmentUploads?.release(rolloutIds)
    for (const rolloutId of new Set(rolloutIds)) {
      if (!rolloutId.startsWith("draft_")) continue
      draftAssetOwners.get(rolloutId)?.()
      draftAssetOwners.delete(rolloutId)
    }
  }
  const rolloutAssets = createRolloutAssets(sessionStoreRoot, {
    validateImage: async (bytes) => {
      const { validateModelImage } = await import(
        "../runtime/models/prepare-model-image.ts"
      )
      await validateModelImage(bytes)
    },
    validatePdf: async (bytes) => {
      const result = await readPdf({ bytes, format: "native" })
      if (!result.ok) throw new Error(result.message)
      if (!Number.isSafeInteger(result.totalPages) || result.totalPages <= 0)
        throw new Error("PDF attachment must contain at least one page.")
    },
    withMutationLease: async (rolloutId, mutate, toolDirectory) => {
      if (
        !engineAssetOwners.has(rolloutId) &&
        engineRegistry.hasSession(rolloutId)
      ) {
        engineAssetOwners.set(
          rolloutId,
          threadStore.retainEphemeralRolloutAssets(rolloutId),
        )
      }
      if (rolloutId.startsWith("draft_") && !draftAssetOwners.has(rolloutId)) {
        draftAssetOwners.set(
          rolloutId,
          threadStore.retainEphemeralRolloutAssets(rolloutId),
        )
      }
      return threadStore.withRolloutAssetMutation(
        rolloutId,
        mutate,
        toolDirectory,
      )
    },
  })
  attachmentUploads = await createAttachmentUploads({
    rolloutAssets,
    temporaryDirectory: join(sessionStoreRoot, "incoming-attachments"),
    ...(allowedOrigins === undefined ? {} : { allowedOrigins: allowedOrigins }),
    releaseDraftRolloutAssets,
  })
  return {
    rolloutAssets,
    releaseDraftRolloutAssets,
    attachmentUploads,
    async resolveSessionRolloutId(sessionId: string) {
      if (engineRegistry.hasSession(sessionId)) return sessionId
      return (await threadStore.readThreadMetadata(sessionId))?.rolloutId
    },
    async discardEngineAssets(id: string) {
      const release = engineAssetOwners.get(id)
      if (!release) return
      try {
        await rolloutAssets.discardEphemeralRolloutFiles(id)
      } finally {
        release()
        engineAssetOwners.delete(id)
      }
    },
  }
}
