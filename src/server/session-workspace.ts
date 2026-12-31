import { realpath } from "node:fs/promises"
import { isAbsolute, relative, sep } from "node:path"
import type { ProjectStore } from "./sqlite-project-store.ts"

function containsDirectory(root: string, directory: string): boolean {
  const pathFromRoot = relative(root, directory)
  return (
    pathFromRoot === "" ||
    (pathFromRoot !== ".." &&
      !pathFromRoot.startsWith(`..${sep}`) &&
      !isAbsolute(pathFromRoot))
  )
}

export async function resolveContainingProjectId(
  projectStore: ProjectStore,
  cwd: string,
): Promise<string | undefined> {
  let canonicalCwd: string
  try {
    canonicalCwd = await realpath(cwd)
  } catch {
    return undefined
  }
  let best: { readonly id: string; readonly length: number } | undefined
  let cursor: string | undefined
  do {
    const page = await projectStore.listProjects({
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const project of page.projects) {
      const roots = await canonicalProjectRoots(project.roots)
      for (const root of roots) {
        if (!containsDirectory(root, canonicalCwd)) continue
        if (best === undefined || root.length > best.length) {
          best = { id: project.id, length: root.length }
        }
      }
    }
    cursor = page.nextCursor
  } while (cursor !== undefined)
  return best?.id
}

export async function resolveProjectConfigRoot(
  projectStore: ProjectStore,
  cwd: string,
  projectId?: string,
): Promise<string> {
  const canonicalCwd = await realpath(cwd)
  const roots =
    projectId === undefined
      ? await registeredProjectRoots(projectStore)
      : await canonicalProjectRoots(
          (await projectStore.readProject(projectId))?.roots ?? [],
        )
  return (
    roots
      .filter((root) => containsDirectory(root, canonicalCwd))
      .sort((left, right) => right.length - left.length)[0] ?? canonicalCwd
  )
}

export async function registeredProjectRoots(
  projectStore: ProjectStore,
): Promise<readonly string[]> {
  const roots: string[] = []
  let cursor: string | undefined
  do {
    const page = await projectStore.listProjects({
      limit: 100,
      ...(cursor === undefined ? {} : { cursor }),
    })
    roots.push(...page.projects.flatMap((project) => project.roots))
    cursor = page.nextCursor
  } while (cursor !== undefined)
  return canonicalProjectRoots([...new Set(roots)])
}

async function canonicalProjectRoots(roots: readonly string[]) {
  const canonicalRoots = await Promise.all(
    roots.map(async (root) => {
      try {
        return await realpath(root)
      } catch (error) {
        // Stored projects may name unavailable sources. Matching one cwd must
        // not depend on permission to traverse unrelated project roots.
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOENT" ||
            error.code === "ENOTDIR" ||
            error.code === "EACCES" ||
            error.code === "EPERM")
        )
          return undefined
        throw error
      }
    }),
  )
  return canonicalRoots.filter((root) => root !== undefined)
}
