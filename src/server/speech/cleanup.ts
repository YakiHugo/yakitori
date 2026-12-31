import type { SpeechCleanupResponse } from "../../protocol/rpc-speech.ts"
import type {
  ModelStreamEvent,
  ModelTarget,
  StreamFn,
} from "../../runtime/models/model.ts"
import { applyDictionaryAliases, collectProjectKeyterms } from "./keyterms.ts"

const CLEANUP_TIMEOUT_MS = 15_000
const CLEANUP_MAX_OUTPUT_TOKENS = 1_024
const MAX_SURROUNDING_CHARS = 400

const CLEANUP_SYSTEM_PROMPT = `You clean up speech-to-text transcripts for a coding assistant input box.

Rules:
- Remove Chinese and English speech disfluencies and filler words (e.g. 呃, 嗯, 那个, 就是说, um, uh) when they are filler.
- Fix obvious homophone/ASR errors and broken punctuation using the provided project keyterms and personal dictionary.
- Apply spoken self-corrections (for example: "用 React，不对，用 Vue" -> "用 Vue").
- Preserve exact code identifiers, file paths, commands, and the speaker's original meaning and language.
- NEVER answer the user's request, NEVER add explanations, and NEVER repeat the surrounding draft text.

Return ONLY a JSON object of the form {"text":"..."}.`

function buildCleanupUserMessage(
  input: Readonly<{
    transcript: string
    keyterms: readonly string[]
    dictionary?: string
    surroundingText?: string
  }>,
): string {
  const sections: string[] = []
  if (input.keyterms.length > 0) {
    sections.push(`Project keyterms: ${input.keyterms.join(", ")}`)
  }
  if (input.dictionary !== undefined && input.dictionary.trim() !== "") {
    sections.push(`Personal dictionary:\n${input.dictionary.trim()}`)
  }
  if (
    input.surroundingText !== undefined &&
    input.surroundingText.trim() !== ""
  ) {
    const trimmedSurrounding = input.surroundingText
      .trim()
      .slice(-MAX_SURROUNDING_CHARS)
    sections.push(
      `Surrounding draft context (reference only, do NOT repeat):\n${trimmedSurrounding}`,
    )
  }
  sections.push(`Transcript to clean:\n${input.transcript}`)
  return sections.join("\n\n")
}

function parseCleanupResponse(raw: string): string | undefined {
  const start = raw.indexOf("{")
  const end = raw.lastIndexOf("}")
  if (start < 0 || end <= start) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined
  }
  const text = (parsed as { text?: unknown }).text
  if (typeof text !== "string") return undefined
  const trimmed = text.trim()
  return trimmed === "" ? undefined : trimmed
}

async function runLlmCleanup(
  input: Readonly<{
    stream: StreamFn
    target: ModelTarget
    userMessage: string
    timeoutMs: number
  }>,
): Promise<string | undefined> {
  let cleaned: string | undefined
  const events: AsyncIterable<ModelStreamEvent> = input.stream({
    target: input.target,
    system: [
      { id: "speech-cleanup", revision: "1", text: CLEANUP_SYSTEM_PROMPT },
    ],
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: input.userMessage }],
      },
    ],
    tools: [],
    toolWireProtocol: "eager",
    maxOutputTokens: CLEANUP_MAX_OUTPUT_TOKENS,
    signal: AbortSignal.timeout(input.timeoutMs),
  })
  for await (const event of events) {
    if (event.type === "response") {
      const textBlock = event.response.content.find(
        (block) => block.type === "text",
      )
      cleaned =
        textBlock === undefined
          ? undefined
          : parseCleanupResponse(textBlock.text)
    } else if (event.type === "failure" || event.type === "cancelled") {
      return undefined
    }
  }
  return cleaned
}

export type CleanupTranscriptInput = Readonly<{
  text: string
  cwd?: string
  contextualStrings?: readonly string[]
  dictionary?: string
  cleanup?: boolean
  cleanupModel?: string
  surroundingText?: string
  stream?: StreamFn
  resolveTarget?: (
    cleanupModel?: string,
  ) => Promise<ModelTarget | undefined> | ModelTarget | undefined
  timeoutMs?: number
}>

export async function cleanupTranscript(
  input: CleanupTranscriptInput,
): Promise<SpeechCleanupResponse> {
  const deterministic = applyDictionaryAliases(input.text, input.dictionary)
  const deterministicChanged = deterministic !== input.text

  if (
    input.cleanup !== true ||
    deterministic.trim() === "" ||
    input.stream === undefined ||
    input.resolveTarget === undefined
  ) {
    return {
      text: deterministic,
      cleaned: deterministicChanged,
    }
  }

  try {
    const target = await input.resolveTarget(input.cleanupModel)
    if (target === undefined) {
      return {
        text: deterministic,
        cleaned: deterministicChanged,
      }
    }

    const keyterms = await collectProjectKeyterms(
      input.cwd,
      input.dictionary,
      input.contextualStrings,
    )
    const userMessage = buildCleanupUserMessage({
      transcript: deterministic,
      keyterms,
      ...(input.dictionary === undefined
        ? {}
        : { dictionary: input.dictionary }),
      ...(input.surroundingText === undefined
        ? {}
        : { surroundingText: input.surroundingText }),
    })

    const llmText = await runLlmCleanup({
      stream: input.stream,
      target,
      userMessage,
      timeoutMs: input.timeoutMs ?? CLEANUP_TIMEOUT_MS,
    })
    if (llmText === undefined) {
      return {
        text: deterministic,
        cleaned: deterministicChanged,
      }
    }

    const finalText = applyDictionaryAliases(llmText, input.dictionary)
    return {
      text: finalText,
      cleaned: true,
    }
  } catch {
    return {
      text: deterministic,
      cleaned: deterministicChanged,
    }
  }
}
