import {
  basename,
  isAbsolute,
  normalize,
  parse,
  relative,
  sep,
} from "node:path"
import { fileURLToPath } from "node:url"
import type { Project, ProjectStore } from "../sqlite-project-store.ts"

export async function readUsageProjects(store: ProjectStore) {
  const projects: Project[] = []
  let cursor: string | undefined
  do {
    const page = await store.listProjects({
      limit: 100,
      ...(cursor ? { cursor } : {}),
    })
    projects.push(...page.projects)
    cursor = page.nextCursor
  } while (cursor)
  return projects
}

export function projectResolver(
  projects: readonly Pick<Project, "id" | "name" | "roots">[],
) {
  const roots = projects
    .flatMap((project) =>
      project.roots.map((path) => ({ path: normalize(path), project })),
    )
    .sort((a, b) => b.path.length - a.path.length)
  const byId = new Map(projects.map((project) => [project.id, project]))
  return (cwd?: string, id?: string) => {
    let path = cwd
    if (path?.startsWith("file:")) {
      try {
        path = fileURLToPath(path)
      } catch (error) {
        if (!(error instanceof TypeError || error instanceof URIError))
          throw error
        path = undefined
      }
    }
    path = path && isAbsolute(path) ? normalize(path) : undefined
    if (path?.endsWith(sep) && path !== parse(path).root)
      path = path.slice(0, -1)
    const explicit = id ? byId.get(id) : undefined
    const matched = path
      ? roots.find((root) => {
          if (explicit && root.project.id !== explicit.id) return false
          const rest = relative(root.path, path)
          return (
            rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
          )
        })
      : undefined
    const project = explicit ?? matched?.project
    if (project)
      return {
        projectKey: project.id,
        name: project.name,
        path: matched?.path ?? project.roots[0] ?? path,
      }
    return path
      ? { projectKey: path, name: basename(path) || parse(path).root, path }
      : undefined
  }
}
