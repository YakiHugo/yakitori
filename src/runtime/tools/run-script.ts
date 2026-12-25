import { isJsonValue } from "../../kernel/index.ts"
import { createContentProjector } from "./result-output.ts"
import { plainToolName } from "./tool-name.ts"
import type { RuntimeTool, ToolResultPresentation } from "./types.ts"

export function createRunScriptTool(): RuntimeTool {
  return {
    toolName: plainToolName("run_script"),
    exposure: "deferred",
    search: {
      source: "runtime",
      searchText:
        "运行脚本 并行读取多个文件 批量调用工具 并发查询 合并过滤搜索结果 JavaScript code mode batch parallel file reads",
    },
    effect: "opaque",
    supportsParallelToolCalls: false,
    composesTools: true,
    approvalRequirement: { kind: "none" },
    description:
      "Run an isolated JavaScript async function body. await tools.search(query, limit) returns callable deferred tools with name, description and inputSchema. The limit is optional. Use await tools.call(name, input) with normal approvals and execution records. Results have ok, output and content. show(result) forwards media. Batch independent calls with Promise.all and return only needed data. Await every call. Serial polling stops after 12 identical settled observations or failures. print/console.log produce text. args contains the supplied JSON arguments. No ambient filesystem, network, process or timers. The VM is fresh each run. Safety bounds include source/arguments 64KiB each, copied output 128KiB, tool replies 2MiB, 64 calls including searches, 64MiB heap, one second cumulative VM CPU, two minutes elapsed time.",
    inputSchema: {
      type: "object",
      properties: {
        code: {
          type: "string",
          description:
            "JavaScript async function body. Await tools.call(name, input); use return for the final JSON value.",
        },
        arguments: {
          description:
            "JSON value available as args inside the script; defaults to null.",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
    async execute(input, context) {
      if (
        typeof input !== "object" ||
        input === null ||
        Object.keys(input).some(
          (key) => key !== "code" && key !== "arguments",
        ) ||
        !("code" in input) ||
        typeof input.code !== "string" ||
        ("arguments" in input && !isJsonValue(input.arguments))
      )
        return {
          ok: false,
          code: "invalid_arguments",
          message: "Expected script code and optional JSON arguments.",
          content: "Expected script code and optional JSON arguments.",
        }
      const args = "arguments" in input ? input.arguments : null
      if (!isJsonValue(args))
        throw new Error("Invalid script arguments after validation.")
      const { runScript } = await import("../script/host.ts")
      const result = await runScript(input.code, args, context)
      const content = [
        ...result.text,
        result.outcome.ok
          ? JSON.stringify(result.outcome.value)
          : result.outcome.message,
      ].join("\n")
      const output = {
        ...result.outcome,
        text: result.text,
        fileObservations: result.fileObservations,
      }
      let presentation: ToolResultPresentation | undefined
      if (result.shown.length) {
        const project = createContentProjector(
          [
            { type: "text", text: content },
            ...result.shown.flatMap((shown) => shown.content),
          ],
          context,
          "script-result.txt",
        )
        const files = result.shown.flatMap((shown) => shown.recoveryFiles ?? [])
        presentation = {
          async toModelContent(budget) {
            const projected = await project(budget)
            return {
              ...projected,
              recoveryFiles: [...(projected.recoveryFiles ?? []), ...files],
            }
          },
        }
      }
      return result.outcome.ok
        ? {
            ok: true,
            output,
            receipt: { storage: "spillable" },
            ...(result.calledTools ? {} : { observationState: "settled" }),
            content,
            ...(presentation ? { presentation } : {}),
          }
        : {
            ok: false,
            code: result.outcome.code,
            message: result.outcome.message,
            output,
            receipt: { storage: "spillable" },
            content,
            ...(presentation ? { presentation } : {}),
          }
    },
  }
}
