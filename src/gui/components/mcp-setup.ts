import type { McpSettingsEntry } from "../../protocol/configuration.ts"

type Setup =
  | { entry: McpSettingsEntry; name: string }
  | { error: "address" | "command" }

export function parseMcpSetup(input: string): Setup {
  const text = input.trim()
  const localHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/i.test(text)
  const domain = /^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:[/?#]|$)/.test(text)
  if (localHost || domain || /^[a-z][\w+.-]*:/i.test(text)) {
    const url = localHost ? `http://${text}` : domain ? `https://${text}` : text
    const parsed = URL.parse(url)
    if (
      !parsed ||
      !/^https?:\/\//i.test(url) ||
      /\s/.test(url) ||
      parsed.username ||
      parsed.password
    )
      return { error: "address" }
    const host = parsed.hostname.replace(/^(?:www\.|mcp\.)/i, "")
    const name = /^(?:localhost|127\.0\.0\.1|\[::1\])$/.test(host)
      ? ["localhost", parsed.port].filter(Boolean).join("-")
      : host.split(".")[0]
    return { entry: { url }, name: safeName(name) }
  }

  const [command, ...args] = commandWords(text) ?? []
  if (!command || !/^(?:[./]|[\w-]+$)/.test(command))
    return { error: "command" }
  const program = command.split("/").at(-1)
  const target = /^(?:npx|uvx|bunx|node|python3?)$/.test(program ?? "")
    ? args.find((arg) => !arg.startsWith("-"))
    : undefined
  const name = target
    ?.split("/")
    .at(-1)
    ?.split("@")[0]
    ?.replace(/^(?:mcp-server-|server-)/, "")
    .replace(/\.(?:m?js|py)$/, "")
  return {
    entry: args.length ? { command, args } : { command },
    name: safeName(name || program),
  }
}

function safeName(value: string | undefined) {
  const name = value?.replace(/[^\w-]+/g, "-")
  return !name || ["constructor", "prototype", "__proto__"].includes(name)
    ? "server"
    : name
}

// The MCP process takes argv directly. Support quoted paths and escaped spaces
// without interpreting shell operators or running anything during setup.
function commandWords(text: string) {
  const words: string[] = []
  let quote = ""
  let word: string | undefined
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (!char || /[\r\n\0]/.test(char)) return
    if (char === "\\" && quote !== "'") {
      const escaped = text[++i]
      if (!escaped || /[\r\n]/.test(escaped)) return
      word = (word ?? "") + escaped
    } else if (char === quote) quote = ""
    else if (quote) word = (word ?? "") + char
    else if (char === "'" || char === '"') {
      quote = char
      word ??= ""
    } else if (/\s/.test(char)) {
      if (word !== undefined) words.push(word)
      word = undefined
    } else if (/[|;&<>`$()]/.test(char)) return
    else word = (word ?? "") + char
  }
  if (quote) return
  if (word !== undefined) words.push(word)
  return words
}
