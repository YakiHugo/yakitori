// This diagnostic recognizes named declarations in ordinary test source. It
// never changes the write decision and does not infer coverage from test code.
export function testDeclarations(path: string, content: string): string[] {
  if (!/(?:\.(?:test|spec)|_test)\.[^./\\]+$/u.test(path)) return []
  const declarations: string[] = []
  for (const match of content.matchAll(
    /^[ \t]*(?:(?<table>test|it|describe)(?:\.\w+)*\.(?:each|for)\s*(?=[(`])|(?<kind>test|it|describe)(?:\.\w+)*\s*\(\s*(?<quote>["'`])(?<title>[^\r\n]*?)\k<quote>|func[ \t]+(?<go>Test\w*)\s*\()/gmu,
  )) {
    const { table, kind, title, go } = match.groups ?? {}
    // Each table registers one group. Its cases may be generated or multiline,
    // so count the registration independently of its arguments and row count.
    declarations.push(go ?? (table ? `${table} (table)` : `${kind} ${title}`))
  }
  return declarations
}

export function removedTestWarning(
  path: string,
  before: readonly string[],
  content: string,
): string | undefined {
  if (before.length === 0) return undefined
  const remaining = new Map<string, number>()
  for (const name of testDeclarations(path, content))
    remaining.set(name, (remaining.get(name) ?? 0) + 1)
  let removed = 0
  for (const name of before) {
    const count = remaining.get(name) ?? 0
    if (count === 0) removed++
    else remaining.set(name, count - 1)
  }
  return removed === 0
    ? undefined
    : `${path}: ${removed} named test declaration(s) removed or renamed. Verify the affected coverage.`
}
