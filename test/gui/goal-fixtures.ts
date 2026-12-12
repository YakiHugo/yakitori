import type { EngineDescriptor } from "../../src/protocol/engine.ts"

const capabilities = {
  resume: false,
  load: true,
  list: false,
  fork: false,
  steer: false,
  queue: false,
  subagents: false,
}
export const reviewEngine = {
  id: "external",
  kind: "acp",
  label: "External agent",
  available: true,
  capabilities,
  catalog: {
    status: "ready",
    updatedAt: Date.now(),
    capabilities,
    commands: [],
    controls: [
      {
        id: "model-id",
        kind: "config",
        category: "model",
        label: "Model",
        value: "base",
        options: [
          { value: "base", label: "Base" },
          { value: "deep", label: "Deep" },
        ],
      },
    ],
    modelOptions: {
      deep: [
        {
          id: "budget",
          kind: "config",
          category: "thought_level",
          label: "Thought",
          value: "normal",
          options: [
            { value: "normal", label: "Standard" },
            { value: "large", label: "Thorough" },
          ],
        },
      ],
    },
  },
} as const satisfies EngineDescriptor
