import type { ImageDetail } from "../../src/protocol/asset-types.ts"
import { plainToolName } from "../../src/runtime/tools/registry.ts"
import type { RuntimeTool } from "../../src/runtime/tools/types.ts"

// The journal owns file references. Inline bytes belong to the wire request.
export function inspectImage(source: Buffer, detail: ImageDetail): RuntimeTool {
  return {
    toolName: plainToolName("inspect"),
    description: "Inspect",
    inputSchema: { type: "object" },
    effect: "observe",
    approvalRequirement: { kind: "none" },
    async execute(_, { rolloutAssets, rolloutId, toolCallId }) {
      if (!rolloutAssets || !rolloutId || !toolCallId)
        throw new Error("Missing rollout asset owner.")
      const { reference } = await rolloutAssets.saveToolFile(
        rolloutId,
        toolCallId,
        "source.png",
        source,
      )
      return {
        ok: true,
        output: "Image",
        content: "Image",
        presentation: {
          toModelContent: () => ({
            content: [
              {
                type: "image",
                mediaType: "image/png",
                file: reference,
                sizeBytes: source.length,
                detail,
              },
            ],
          }),
        },
      }
    },
  }
}
