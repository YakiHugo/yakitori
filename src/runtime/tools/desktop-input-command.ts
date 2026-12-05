export type HereDocumentInput = Readonly<{ text: string; quoted: boolean }>

// Scope the check to source actually consumed by a known interpreter. Source
// printed by another command, later arguments and scripts on disk are opaque.
export function isDesktopInputCommand(
  name: string,
  args: readonly string[],
  stdin?: HereDocumentInput,
): boolean {
  if (name === "xcrun" && args[0] === "swift") {
    return isDesktopInputCommand("swift", args.slice(1), stdin)
  }
  if (name === "cliclick") return cliclickSendsInput(args, stdin)
  const osascript = name === "osascript"
  const python = /^python(?:[23](?:\.\d+)?)?$/.test(name)
  if (!osascript && !python && name !== "swift") return false

  const expressions: string[] = []
  const flag = python ? "-c" : "-e"
  let javascript = false
  let readsStdin = true
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (!arg) continue
    if (arg === flag || (arg.startsWith(flag) && (osascript || python))) {
      const expression = arg === flag ? args[++index] : arg.slice(2)
      if (expression !== undefined) expressions.push(expression)
      if (python) break // All remaining arguments belong to the script.
    } else if (osascript && arg.startsWith("-l")) {
      javascript =
        (arg.slice(2) || args[++index])?.toLowerCase() === "javascript"
    } else if (osascript && arg === "-s") {
      index++
    } else if (arg === "-" || arg === "--" || !arg.startsWith("-")) {
      readsStdin =
        arg === "-" ||
        (arg === "--" && (!args[index + 1] || args[index + 1] === "-"))
      break
    }
  }
  const source = expressions.length
    ? expressions.join("\n")
    : readsStdin
      ? stdin?.text
      : undefined
  if (!source) return false
  if (osascript && !javascript) {
    const code = source.replace(appleScriptLiterals, preserveSystemEvents)
    return (
      /\b(?:app|application)\s+(?:id\s+)?"System Events"/i.test(code) &&
      /\b(?:keystroke|key\s+code|click|perform\s+action)\b/i.test(code)
    )
  }

  const code = source.replace(
    python ? pythonLiterals : cStyleLiterals,
    preserveSystemEvents,
  )
  if (
    osascript &&
    /\bApplication\s*\(\s*"System Events"\s*\)/i.test(code) &&
    /\.\s*(?:keystroke|keyCode|click|perform)\s*\(/.test(code)
  ) {
    return true
  }
  if (
    /\b(?:CGEvent(?:Post|PostToPid|PostToPSN|TapPostEvent)|CGWarpMouseCursorPosition|CGDisplayMoveCursorToPoint|CGPost(?:Keyboard|Mouse|ScrollWheel)Event)\s*\(/.test(
      code,
    )
  ) {
    return true
  }
  return (
    name === "swift" &&
    /\b(?:CoreGraphics|CGEvent)\b/.test(code) &&
    /\.\s*(?:post\s*\(\s*tap\s*:|postToPid\s*\()/.test(code)
  )
}

const appleScriptLiterals =
  /"(?:\\[\s\S]|[^"\\])*"|\(\*[\s\S]*?\*\)|(?:--|#)[^\n]*/g
const pythonLiterals =
  /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|#[^\n]*/g
const cStyleLiterals =
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g

function preserveSystemEvents(token: string): string {
  return /^(["'])(?:system events|com\.apple\.systemevents)\1$/i.test(token)
    ? '"System Events"'
    : " "
}

function cliclickSendsInput(
  args: readonly string[],
  stdin?: HereDocumentInput,
): boolean {
  let index = 0
  let dryRun = false
  let restorePosition = false
  let file: string | undefined
  while (index < args.length) {
    const arg = args[index]
    if (!arg?.startsWith("-")) break
    index++
    if (arg === "--") break
    if (["-h", "-V", "-n", "-o"].includes(arg)) return false
    if (arg === "-r") restorePosition = true
    const option = arg.slice(0, 2)
    if (!["-m", "-d", "-f", "-e", "-w"].includes(option)) continue
    const value = arg.slice(2) || args[index++]
    if (option === "-m") dryRun = value?.split(":")[0] === "test"
    if (option === "-f") file = value
  }
  if (dryRun) return false
  // Restoring the pointer dispatches a move even after an otherwise read-only query.
  if (restorePosition && (file !== undefined || index < args.length))
    return true
  if (file !== undefined) {
    // -f gives this input utility its entire action list. Admit an inspectable
    // stream of position/print/color/wait commands; defer opaque lists to CUA.
    if (
      file !== "-" ||
      !stdin ||
      (!stdin.quoted && /[$\x60\\]/.test(stdin.text))
    )
      return true
    return stdin.text.split("\n").some((line) => {
      const command = line.trim()
      return (
        command !== "" &&
        !command.startsWith("#") &&
        !/^(?:p(?:$|:)|cp:|w:)/.test(command)
      )
    })
  }
  return args
    .slice(index)
    .some((word) => /^(?:c|dc|tc|rc|m|dd|dm|du|kd|ku|kp|t|type):/.test(word))
}
