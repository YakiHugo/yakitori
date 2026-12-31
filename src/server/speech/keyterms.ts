import { readFile } from "node:fs/promises"
import { basename, isAbsolute, join, resolve } from "node:path"

export const BUILTIN_CODING_KEYTERMS: readonly string[] = [
  "Yakitori",
  "Codex",
  "Claude Code",
  "ChatGPT",
  "OpenAI",
  "Gemini",
  "GitHub",
  "TypeScript",
  "JavaScript",
  "WebSocket",
  "SQLite",
  "pnpm",
  "ProseMirror",
  "Electron",
  "macOS",
  "React",
  "Swift",
  "MCP",
  "ACP",
  "subagent",
  "worktree",
  "regex",
  "localhost",
]

const MAX_DICTIONARY_ENTRIES = 100
const MAX_COLLECTED_KEYTERMS = 80

export type DictionaryAlias = Readonly<{
  from: string
  to: string
}>

export type ParsedPersonalDictionary = Readonly<{
  terms: readonly string[]
  aliases: readonly DictionaryAlias[]
}>

export function parsePersonalDictionary(
  text: string,
): ParsedPersonalDictionary {
  const terms: string[] = []
  const aliases: DictionaryAlias[] = []
  const seenTerms = new Set<string>()
  const seenAliases = new Set<string>()

  const addTerm = (term: string) => {
    const key = term.toLowerCase()
    if (seenTerms.has(key)) return
    seenTerms.add(key)
    terms.push(term)
  }

  let parsedCount = 0
  const lines = text.split(/\r?\n/)
  for (const rawLine of lines) {
    if (parsedCount >= MAX_DICTIONARY_ENTRIES) break
    const trimmedLine = rawLine.trim()
    if (trimmedLine === "" || trimmedLine.startsWith("#")) continue

    const entries = trimmedLine.split(/[,，]+/)
    for (const rawEntry of entries) {
      if (parsedCount >= MAX_DICTIONARY_ENTRIES) break
      const entry = rawEntry.trim()
      if (entry === "") continue
      parsedCount += 1

      const aliasMatch = /^(.+?)\s*(?:=>|->)\s*(.+)$/.exec(entry)
      if (aliasMatch !== null) {
        const from = aliasMatch[1]?.trim() ?? ""
        const to = aliasMatch[2]?.trim() ?? ""
        if (from === "" || to === "") continue
        const fromKey = from.toLowerCase()
        if (!seenAliases.has(fromKey)) {
          seenAliases.add(fromKey)
          aliases.push({ from, to })
        }
        addTerm(to)
      } else {
        addTerm(entry)
      }
    }
  }

  return { terms, aliases }
}

async function readGitBranchWords(cwd: string): Promise<readonly string[]> {
  let headContent: string | undefined
  const gitDirPath = join(cwd, ".git")
  try {
    headContent = await readFile(join(gitDirPath, "HEAD"), "utf8")
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? (error as NodeJS.ErrnoException).code
        : undefined
    // Worktrees store a `.git` file pointing at the actual gitdir.
    if (code === "ENOTDIR" || code === "ENOENT") {
      try {
        const dotGit = await readFile(gitDirPath, "utf8")
        const match = /^gitdir:\s*(.+)$/im.exec(dotGit.trim())
        const rawDir = match?.[1]?.trim()
        if (rawDir) {
          const resolvedDir = isAbsolute(rawDir) ? rawDir : resolve(cwd, rawDir)
          headContent = await readFile(join(resolvedDir, "HEAD"), "utf8")
        }
      } catch {
        return []
      }
    } else {
      return []
    }
  }

  if (headContent === undefined) return []
  const refMatch = /^ref:\s*refs\/heads\/(.+)$/m.exec(headContent.trim())
  const branchName = refMatch?.[1]?.trim()
  if (!branchName) return []

  const words: string[] = []
  for (const part of branchName.split(/[^A-Za-z0-9\u4E00-\u9FFF]+/)) {
    const token = part.trim()
    if (token.length < 2 || /^\d+$/.test(token)) continue
    words.push(token)
  }
  return words
}

export async function collectProjectKeyterms(
  cwd?: string,
  dictionary?: string,
  extra?: readonly string[],
): Promise<readonly string[]> {
  const result: string[] = []
  const seen = new Set<string>()

  const push = (value: string) => {
    if (result.length >= MAX_COLLECTED_KEYTERMS) return
    const trimmed = value.trim()
    if (trimmed === "") return
    const key = trimmed.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    result.push(trimmed)
  }

  if (dictionary !== undefined && dictionary.trim() !== "") {
    const parsed = parsePersonalDictionary(dictionary)
    for (const term of parsed.terms) push(term)
  }

  if (extra !== undefined) {
    for (const item of extra) push(item)
  }

  if (cwd !== undefined && cwd.trim() !== "") {
    const dirName = basename(cwd.trim())
    if (dirName !== "" && dirName !== "/" && dirName !== ".") {
      push(dirName)
    }
    const branchWords = await readGitBranchWords(cwd)
    for (const word of branchWords) push(word)
  }

  for (const builtin of BUILTIN_CODING_KEYTERMS) push(builtin)

  return result
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function isAsciiWordPattern(value: string): boolean {
  return (
    /^[A-Za-z0-9_\-. ]+$/.test(value) &&
    /^[A-Za-z0-9_]/.test(value) &&
    /[A-Za-z0-9_]$/.test(value)
  )
}

export function applyDictionaryAliases(
  text: string,
  dictionary?: string,
): string {
  let output = text
  if (dictionary !== undefined && dictionary.trim() !== "") {
    const { aliases } = parsePersonalDictionary(dictionary)
    const sorted = [...aliases].sort((a, b) => b.from.length - a.from.length)
    for (const alias of sorted) {
      const escaped = escapeRegExp(alias.from)
      const pattern = isAsciiWordPattern(alias.from)
        ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "gi")
        : new RegExp(escaped, "gi")
      output = output.replace(pattern, () => alias.to)
    }
  }
  return output.replace(/ +([，。？！；：、])/g, "$1")
}
