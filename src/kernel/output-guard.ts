const DEFAULT_MAX_QUEUED_BYTES = 8 * 1024 * 1024

type RawWrite = (
  chunk: string | Uint8Array,
  callback?: (error?: Error | null) => void,
) => boolean

type StdoutGuardState = {
  readonly rawStdoutWrite: RawWrite
  readonly rawStderrWrite: RawWrite
  readonly originalStdoutWrite: typeof process.stdout.write
  readonly onStdoutError: (error: NodeJS.ErrnoException) => void
  readonly onStderrError: (error: NodeJS.ErrnoException) => void
  broken: boolean
}

let guardState: StdoutGuardState | undefined
let queuedBytes = 0
let writeTail: Promise<void> = Promise.resolve()

export function installStdioErrorHandlers(): () => void {
  const onStdoutError = (error: NodeJS.ErrnoException): void => {
    if (guardState) guardState.broken = true
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") return
  }
  const onStderrError = (error: NodeJS.ErrnoException): void => {
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") return
  }
  process.stdout.on("error", onStdoutError)
  process.stderr.on("error", onStderrError)
  return () => {
    process.stdout.off("error", onStdoutError)
    process.stderr.off("error", onStderrError)
  }
}

// Redirects accidental stdout writes (console.log, dependency logs) to stderr
// while reserving raw stdout exclusively for writeRawStdout().
export function takeOverStdout(): void {
  if (guardState !== undefined) return
  const rawStdoutWrite = process.stdout.write.bind(process.stdout) as RawWrite
  const rawStderrWrite = process.stderr.write.bind(process.stderr) as RawWrite
  const originalStdoutWrite = process.stdout.write
  const onStdoutError = (error: NodeJS.ErrnoException): void => {
    if (guardState) guardState.broken = true
    if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") return
  }
  const onStderrError = (): void => {}
  process.stdout.on("error", onStdoutError)
  process.stderr.on("error", onStderrError)

  process.stdout.write = ((
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void,
  ): boolean => {
    const done =
      typeof encodingOrCallback === "function" ? encodingOrCallback : callback
    try {
      return rawStderrWrite(chunk, done)
    } catch {
      done?.(null)
      return false
    }
  }) as typeof process.stdout.write

  guardState = {
    rawStdoutWrite,
    rawStderrWrite,
    originalStdoutWrite,
    onStdoutError,
    onStderrError,
    broken: false,
  }
}

export function restoreStdout(): void {
  if (guardState === undefined) return
  process.stdout.write = guardState.originalStdoutWrite
  process.stdout.off("error", guardState.onStdoutError)
  process.stderr.off("error", guardState.onStderrError)
  guardState = undefined
}

export function isStdoutTakenOver(): boolean {
  return guardState !== undefined
}

export function isStdoutBroken(): boolean {
  return guardState?.broken === true || process.stdout.destroyed
}

export function writeRawStdout(
  text: string,
  maxQueuedBytes = DEFAULT_MAX_QUEUED_BYTES,
): Promise<void> {
  if (text.length === 0) return Promise.resolve()
  if (isStdoutBroken()) {
    return Promise.reject(new Error("stdout stream is closed."))
  }
  const bytes = Buffer.byteLength(text, "utf8")
  if (queuedBytes + bytes > maxQueuedBytes) {
    return Promise.reject(
      new Error(`stdout outbound queue exceeded ${maxQueuedBytes} bytes.`),
    )
  }
  queuedBytes += bytes
  const rawWrite =
    guardState?.rawStdoutWrite ??
    (process.stdout.write.bind(process.stdout) as RawWrite)
  const step = writeTail.then(async () => {
    try {
      if (isStdoutBroken()) throw new Error("stdout stream is closed.")
      await writeChunkWithBackpressure(rawWrite, text)
    } finally {
      queuedBytes = Math.max(0, queuedBytes - bytes)
    }
  })
  writeTail = step.catch(() => {})
  return step
}

export async function flushRawStdout(): Promise<void> {
  while (true) {
    const tail = writeTail
    await tail
    if (tail === writeTail) return
  }
}

function writeChunkWithBackpressure(
  rawWrite: RawWrite,
  text: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let drained = false
    let wrote = false
    const finish = (error?: Error | null): void => {
      process.stdout.off("drain", onDrain)
      process.stdout.off("error", onError)
      process.stdout.off("close", onClose)
      if (error != null) reject(error)
      else resolve()
    }
    const onDrain = (): void => {
      drained = true
      if (wrote) finish()
    }
    const onError = (error: Error): void => {
      finish(error)
    }
    const onClose = (): void => {
      finish(new Error("stdout stream closed before write completed."))
    }
    process.stdout.once("error", onError)
    process.stdout.once("close", onClose)
    const ok = rawWrite(text, (error) => {
      if (error != null) {
        finish(error)
        return
      }
      wrote = true
      if (ok || drained) finish()
    })
    if (!ok) {
      process.stdout.once("drain", onDrain)
    }
  })
}
