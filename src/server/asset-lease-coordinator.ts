import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { JsonlThreadStore } from "../core/index.ts"
import { createRolloutAssets } from "../core/rollout-assets.ts"
import { readPdf } from "../runtime/tools/read-pdf.ts"
import {
  type AttachmentUploads,
  createAttachmentUploads,
} from "./attachment-uploads.ts"
import type { EngineRegistry } from "./engine-registry.ts"

export async function createAssetLeaseCoordinator(
  threadStore: JsonlThreadStore,
  engineRegistry: EngineRegistry,
  sessionStoreRoot: string,
  allowedOrigins: readonly string[] | undefined,
) {
  // Observed sessions own attachment files through their SQLite identities,
  // so restore their leases before the native store collects orphan files.
  const engineAssetOwners = new Set<string>()
  for (const { id } of engineRegistry.list()) {
    threadStore.retainEphemeralRolloutAssets(id)
    engineAssetOwners.add(id)
  }
  await threadStore.initialize()
  const ephemeralAssetOwners = new Map<string, () => void>()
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
    withMutationLease: async (rolloutId, mutate) => {
      if (
        !engineAssetOwners.has(rolloutId) &&
        engineRegistry.hasSession(rolloutId)
      ) {
        threadStore.retainEphemeralRolloutAssets(rolloutId)
        engineAssetOwners.add(rolloutId)
      }
      if (rolloutId.startsWith("draft_") && !draftAssetOwners.has(rolloutId)) {
        draftAssetOwners.set(
          rolloutId,
          threadStore.retainEphemeralRolloutAssets(rolloutId),
        )
      }
      return threadStore.withRolloutAssetMutation(rolloutId, async () => {
        if (
          ephemeralAssetOwners.has(rolloutId) ||
          draftAssetOwners.has(rolloutId) ||
          engineAssetOwners.has(rolloutId)
        )
          await mkdir(join(sessionStoreRoot, "rollouts", rolloutId), {
            recursive: true,
          })
        return mutate()
      })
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
    retainEphemeral(id: string) {
      ephemeralAssetOwners.set(id, threadStore.retainEphemeralRolloutAssets(id))
    },
    releaseEphemeral(id: string) {
      ephemeralAssetOwners.get(id)?.()
      ephemeralAssetOwners.delete(id)
    },
  }
}
