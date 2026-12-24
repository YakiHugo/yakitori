import { readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import { dirname, relative, resolve, sep } from "node:path"
import ts from "typescript"
import { expect, it } from "vitest"

const layers: Record<string, readonly string[]> = {
  protocol: [],
  shared: ["protocol"],
  kernel: ["protocol"],
  core: ["protocol", "shared", "kernel"],
  mates: ["protocol", "kernel"],
  runtime: ["protocol", "shared", "kernel", "core"],
  server: ["protocol", "shared", "kernel", "core", "mates", "runtime"],
  cli: ["protocol", "shared", "kernel", "server"],
  gui: ["protocol", "shared"],
  desktop: ["protocol", "kernel"],
}

const root = resolve("src")
const codeExtensions = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]
const files = ts.sys.readDirectory(root, codeExtensions).sort()
const config = ts.readConfigFile("tsconfig.json", ts.sys.readFile)
const { options } = ts.parseJsonConfigFileContent(
  config.config,
  ts.sys,
  resolve("."),
)
const cache = ts.createModuleResolutionCache(
  resolve("."),
  (path) => path,
  options,
)

function moduleSpecifier(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
    return node.moduleSpecifier
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
    return node.argument.literal
  if (ts.isExternalModuleReference(node)) return node.expression
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"))
  )
    return node.arguments[0]
  return undefined
}

function layer(path: string): string {
  return relative(root, path).split(sep)[0] ?? ""
}

function boundaryViolation(
  file: string,
  name: string,
  target: string | undefined,
  typeOnly: boolean,
): string | undefined {
  const owner = layer(file)
  const destination = target && layer(target)
  const allowed = layers[owner] ?? []
  if (destination && destination !== owner && !allowed.includes(destination)) {
    const choices =
      allowed.map((dir) => `src/${dir}/`).join(", ") || "its own modules only"
    return `src/${owner}/ may depend on ${choices}. Put cross-process contracts in src/protocol/, portable projections in src/shared/, and backend primitives in src/kernel/.`
  }
  if (
    dirname(file) === resolve(root, "runtime") &&
    file !== resolve(root, "runtime/index.ts") &&
    target?.startsWith(resolve(root, "runtime/providers") + sep)
  )
    return "Route concrete providers through the model services. The runtime entry point may re-export their public API."
  if (owner !== "desktop" && /^electron(?:\/|$)/.test(name))
    return "Electron APIs belong in src/desktop/. Expose a protocol contract to other hosts."
  if (
    ["protocol", "shared", "gui"].includes(owner) &&
    (name.startsWith("node:") || isBuiltin(name))
  )
    return "Move Node I/O into a backend or desktop adapter and pass portable data across this boundary."
  if (
    owner === "protocol" &&
    !target &&
    !(name === "@modelcontextprotocol/client" && typeOnly)
  )
    return "Keep protocol definitions self-contained. The external MCP schema is a type-only import."
  if (
    file === resolve(root, "server/engines/engine.ts") &&
    destination !== "protocol"
  )
    return "Define engine port contracts in src/protocol/."
  return undefined
}

function localTarget(file: string, name: string): string | undefined {
  const specifier = name.replace(/\?.*$/, "")
  const resolved = ts.resolveModuleName(
    specifier,
    file,
    options,
    ts.sys,
    cache,
  ).resolvedModule
  let target = resolved?.resolvedFileName
  // TypeScript does not resolve Vite assets such as CSS or SVG.
  if (!target && specifier.startsWith("."))
    target = resolve(dirname(file), specifier)
  if (!target && specifier.startsWith("@/"))
    target = resolve(root, "gui", specifier.slice(2))
  if (!target && specifier.startsWith("/src/"))
    target = resolve(root, specifier.slice(5))
  return target?.startsWith(root + sep) ? target : undefined
}

it("keeps source dependencies within their layer and host and free of cycles, including type imports", () => {
  const errors: string[] = []
  const graph = new Map(files.map((file) => [file, new Set<string>()]))
  for (const [file, dependencies] of graph) {
    if (!Object.hasOwn(layers, layer(file)))
      errors.push(
        `${relative(root, file)}: declare the new layer and its allowed dependencies.`,
      )
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      false,
    )
    function visit(node: ts.Node): void {
      ts.forEachChild(node, visit)
      const specifier = moduleSpecifier(node)
      if (!specifier) return
      const line =
        source.getLineAndCharacterOfPosition(specifier.getStart(source)).line +
        1
      const location = `src/${relative(root, file)}:${line}`
      if (!ts.isStringLiteralLike(specifier)) {
        errors.push(
          `${location}: use literal module paths so architecture checks can resolve the dependency.`,
        )
        return
      }
      const name = specifier.text
      const target = localTarget(file, name)
      if (target && graph.has(target)) dependencies.add(target)
      const typeOnly =
        ts.isImportTypeNode(node) ||
        (ts.isImportDeclaration(node) &&
          node.importClause?.isTypeOnly === true) ||
        (ts.isExportDeclaration(node) && node.isTypeOnly)
      const problem = boundaryViolation(file, name, target, typeOnly)
      if (problem) errors.push(`${location} → ${name}: ${problem}`)
    }
    visit(source)
  }

  // A back edge to a module on the current DFS path closes an actual cycle.
  const visited = new Set<string>()
  const path = new Set<string>()
  function visit(file: string): void {
    if (path.has(file)) {
      const stack = [...path]
      const cycle = stack.slice(stack.indexOf(file)).concat(file)
      errors.push(
        `${cycle.map((entry) => relative(root, entry)).join(" → ")}: break the cycle by importing the owning module directly or moving shared types below both consumers.`,
      )
      return
    }
    if (visited.has(file)) return
    visited.add(file)
    path.add(file)
    for (const dependency of graph.get(file) ?? []) visit(dependency)
    path.delete(file)
  }
  for (const file of files) visit(file)
  expect(errors, errors.join("\n")).toEqual([])
})

it("typechecks portable protocol and shared code without browser DOM globals", () => {
  const portable = new Set(
    files.filter((file) => ["protocol", "shared"].includes(layer(file))),
  )
  // Node's ambient types also supply cross-host Web APIs such as URL and crypto.
  const portableOptions: ts.CompilerOptions = {
    ...options,
    allowJs: true,
    checkJs: true,
    skipLibCheck: false,
    lib: ["lib.esnext.d.ts"],
    types: ["node"],
  }
  const host = ts.createCompilerHost(portableOptions)
  const readFile = host.readFile
  // React publishes empty DOM interfaces for headless builds. Loading those
  // ambient placeholders would make an accidental HTMLElement typecheck.
  host.readFile = (file) =>
    file.endsWith("/@types/react/global.d.ts") ? "" : readFile(file)
  const program = ts.createProgram([...portable], portableOptions, host)
  const errors: string[] = []
  for (const source of program.getSourceFiles()) {
    if (
      program.isSourceFileDefaultLibrary(source) &&
      /[/\\]lib\.dom[.]/.test(source.fileName)
    )
      errors.push(
        `${source.fileName}: remove the DOM library reference from the portable dependency tree.`,
      )
    if (!portable.has(source.fileName)) continue
    for (const diagnostic of program.getSemanticDiagnostics(source)) {
      const line =
        source.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1
      errors.push(
        `src/${relative(root, source.fileName)}:${line}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}. Keep DOM access and browser types in src/gui/ or src/desktop/.`,
      )
    }
  }
  expect(errors, errors.join("\n")).toEqual([])
})
