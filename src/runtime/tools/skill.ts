import { dirname } from "node:path"
import {
  getSkillDependencyDiagnostics,
  SKILL_BODY_READ_BYTES,
  type SkillMcpServer,
  type SkillMetadata,
  type SkillResourceReader,
} from "../extensions/skills.ts"
import { isFileSystemError, utf8Prefix } from "../instruction-files.ts"
import { noToolApprovalRequired } from "./approval-requirements.ts"
import { plainToolName } from "./tool-name.ts"
import type { RuntimeTool } from "./types.ts"

export function createSkillTool(
  catalog?: Readonly<{
    skills: readonly SkillMetadata[]
    resources: SkillResourceReader
    mcpServers: readonly SkillMcpServer[] | undefined
  }>,
): RuntimeTool {
  return {
    toolName: plainToolName("skill"),
    description:
      "Load a skill from the current catalog by name. For duplicate names, provide its exact catalog path.",
    inputSchema: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: { type: "string", minLength: 1 },
        path: { type: "string" },
      },
    },
    effect: "observe",
    supportsParallelToolCalls: true,
    approvalRequirement: noToolApprovalRequired,
    async execute(input) {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        !("name" in input) ||
        typeof input.name !== "string" ||
        !input.name.trim() ||
        ("path" in input && typeof input.path !== "string") ||
        Object.keys(input).some((key) => key !== "name" && key !== "path")
      ) {
        const message =
          "Provide a skill name and optionally its exact catalog path."
        return {
          ok: false,
          code: "invalid_tool_input",
          message,
          content: message,
        }
      }
      const matches =
        catalog?.skills.filter(
          (skill) =>
            skill.name === input.name &&
            (!("path" in input) || skill.path === input.path),
        ) ?? []
      const [skill] = matches
      if (!catalog || !skill || matches.length !== 1) {
        const message =
          matches.length > 1
            ? `Choose a catalog path for this name: ${matches.map((entry) => entry.path).join(", ")}.`
            : "Skill unavailable in the current catalog."
        return {
          ok: false,
          code: "skill_unavailable",
          message,
          content: message,
        }
      }
      try {
        const result = await catalog.resources.read(
          skill,
          SKILL_BODY_READ_BYTES,
        )
        const body = utf8Prefix(result.text, SKILL_BODY_READ_BYTES)
        const diagnostics =
          catalog.mcpServers === undefined
            ? []
            : getSkillDependencyDiagnostics([skill], catalog.mcpServers).map(
                (diagnostic) => diagnostic.message,
              )
        const root = /^[a-z][a-z0-9+.-]*:\/\//iu.test(skill.path)
          ? new URL(".", skill.path).href
          : dirname(skill.path)
        const output = {
          name: skill.name,
          path: skill.path,
          root,
          body,
          truncated: result.truncated || body !== result.text,
          diagnostics,
        }
        return { ok: true, output, content: JSON.stringify(output) }
      } catch (error) {
        if (!isFileSystemError(error)) throw error
        return {
          ok: false,
          code: "skill_read_failed",
          message: error.message,
          content: error.message,
        }
      }
    },
  }
}
