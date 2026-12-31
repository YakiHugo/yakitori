import { constants } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"
import { basename, isAbsolute, resolve, sep } from "node:path"
import { ATTACHMENT_FILE_SAFETY_BYTES } from "../../protocol/attachment-upload.ts"

// Only a direct owner command can select a file. Never follow paths from
// generated markdown, tool output, quoted messages, or incoming attachments.
export async function readWeixinFile(
  workspace: string,
  path: string,
  internalRoots: readonly string[],
) {
  if (
    !path ||
    isAbsolute(path) ||
    /[\p{Cc}\p{Cf}\\:]/u.test(path) ||
    path.split("/").some((part) => !part || part.startsWith(".")) ||
    /^(?:id_(?:rsa|ecdsa|ed25519)|credentials(?:\.json)?|.*\.(?:key|pem|p12|pfx))$/i.test(
      basename(path),
    )
  )
    throw new Error("Invalid WeChat file path.")

  const target = resolve(await realpath(workspace), path)
  if ((await realpath(target)) !== target)
    throw new Error("WeChat cannot send files via symbolic links.")
  for (const root of internalRoots) {
    const resolved = await realpath(root).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return resolve(root)
        throw error
      },
    )
    if (target === resolved || target.startsWith(resolved + sep))
      throw new Error("Yakitori internal files cannot be sent.")
  }
  const before = await lstat(target, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n)
    throw new Error("Expected an unlinked regular file.")
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const info = await file.stat({ bigint: true })
    if (
      info.dev !== before.dev ||
      info.ino !== before.ino ||
      info.size <= 0n ||
      info.size > ATTACHMENT_FILE_SAFETY_BYTES ||
      (await realpath(target)) !== target
    )
      throw new Error("Invalid WeChat file snapshot.")
    const bytes = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
      )
      if (!bytesRead) throw new Error("Incomplete WeChat file snapshot.")
      offset += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (after.ctimeNs !== info.ctimeNs || after.size !== info.size)
      throw new Error("WeChat file changed during read.")
    const kind = /\.(?:png|jpe?g|gif|webp)$/i.test(path)
      ? "image"
      : /\.mp4$/i.test(path)
        ? "video"
        : "file"
    return { bytes, fileName: basename(path), kind } as const
  } finally {
    await file.close()
  }
}
