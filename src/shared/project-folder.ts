export const defaultProjectsDirectory = "Yakitori"

// Existing folders can have independent display names. Only a new folder
// needs a single path component.
export function isProjectFolderName(name: string): boolean {
  return (
    name !== "" && name !== "." && name !== ".." && !/[/\\:\p{Cc}]/u.test(name)
  )
}
