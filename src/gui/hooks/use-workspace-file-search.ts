import { useCallback, useRef } from "react"
import { getAppRpcClient } from "../lib/rpc-client.ts"

export function useWorkspaceFileSearch(apiBase: string, cwd?: string) {
  const cached = useRef<
    | {
        apiBase: string
        cwd: string
        index: Promise<{ paths: readonly string[]; directories: Set<string> }>
      }
    | undefined
  >(undefined)

  const searchFiles = useCallback(
    async (query: string) => {
      if (cwd === undefined) return []
      // Reuse the workspace index across keystrokes. Only the current directory
      // is cached, so switching projects doesn't retain their indices.
      let current = cached.current
      if (current?.apiBase !== apiBase || current.cwd !== cwd) {
        const index = getAppRpcClient(apiBase)
          .request("workspace/findFiles", { cwd, query: "", limit: 20_000 })
          .then(({ paths }) => {
            const directories = new Set<string>()
            for (const path of paths) {
              for (
                let end = path.indexOf("/");
                end !== -1;
                end = path.indexOf("/", end + 1)
              )
                directories.add(path.slice(0, end))
            }
            return { paths: [...directories, ...paths], directories }
          })
        current = { apiBase, cwd, index }
        cached.current = current
        void index.catch(() => {
          if (cached.current?.index === index) cached.current = undefined
        })
      }
      const { paths, directories } = await current.index
      const needle = query.toLowerCase()
      return paths
        .flatMap((path) => {
          const name = path.split("/").at(-1) ?? path
          const rank = needle && name.toLowerCase().includes(needle) ? 0 : 1
          if (rank === 1 && !path.toLowerCase().includes(needle)) return []
          return [{ name, path, rank }]
        })
        .sort(
          (left, right) =>
            left.rank - right.rank ||
            left.path.length - right.path.length ||
            left.path.localeCompare(right.path),
        )
        .slice(0, 20)
        .map(({ name, path }) => ({
          name,
          path,
          kind: directories.has(path) ? ("folder" as const) : ("file" as const),
        }))
    },
    [apiBase, cwd],
  )

  return cwd ? searchFiles : undefined
}
