import { join, resolve } from "node:path"
import { loadLocalEnvFile, resolveYakitoriHome } from "../kernel/env-file.ts"

// Resolves `--home > YAKITORI_HOME > ~/.yakitori` once during CLI bootstrap,
// syncs process.env.YAKITORI_HOME so nested modules (such as instruction-files)
// read the same directory, and loads `<home>/.env` matching packaged Desktop.
// Deliberately never loads an arbitrary process.cwd()/.env.
export function resolveCliHome(explicitHome?: string): string {
  const resolved = resolve(explicitHome ?? resolveYakitoriHome())
  process.env.YAKITORI_HOME = resolved
  loadLocalEnvFile(join(resolved, ".env"))
  return resolved
}

export function sessionStoreRootForHome(home: string): string {
  return join(home, "sessions")
}
