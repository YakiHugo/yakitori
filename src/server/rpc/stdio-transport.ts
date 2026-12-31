import { once } from "node:events"
import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"
import {
  consoleOperationalFailureReporter,
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "../operational-errors.ts"
import type { MessageProcessor } from "./message-processor.ts"
import { PARSE_ERROR } from "./messages.ts"

const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_OUTBOUND_BYTES = 8 * 1024 * 1024

export type StdioRpcTransportOptions = Readonly<{
  processor: MessageProcessor
  input?: Readable
  output?: Writable
  writeFrame?: (frame: string) => Promise<void>
  flushOutput?: () => Promise<void>
  maxLineBytes?: number
  maxOutboundBytes?: number
  reportOperationalFailure?: OperationalFailureReporter
}>

export type StdioRpcTransport = Readonly<{
  readonly connectionId: number
  readonly closed: Promise<void>
  close(): Promise<void>
}>

// Attaches Yakitori RPC over newline-delimited JSON (NDJSON) to a Readable/Writable
// pair (stdin/stdout by default). Handles chunked UTF-8, CRLF, bounded line and
// outbound buffers, and bounded teardown on EOF, EPIPE, or explicit close().
export function attachStdioRpcTransport(
  options: StdioRpcTransportOptions,
): StdioRpcTransport {
  const input = options.input ?? process.stdin
  const output = options.output ?? process.stdout
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES
  const maxOutboundBytes =
    options.maxOutboundBytes ?? DEFAULT_MAX_OUTBOUND_BYTES
  const reporter =
    options.reportOperationalFailure ?? consoleOperationalFailureReporter

  const handle = options.processor.openConnection()
  const decoder = new StringDecoder("utf8")
  let buffer = ""
  let inputEnded = false
  let outputClosed = false
  let closePromise: Promise<void> | undefined
  let outboundBytes = 0
  let outboundTail: Promise<void> = Promise.resolve()

  const writeLine = (frame: string): void => {
    if (outputClosed) return
    const line = `${frame}\n`
    const bytes = Buffer.byteLength(line, "utf8")
    if (outboundBytes + bytes > maxOutboundBytes) {
      reportOperationalFailure(reporter, {
        component: "stdio-transport",
        operation: "outbound-overflow",
        cause: new Error(
          `Stdio outbound queue exceeded ${maxOutboundBytes} bytes.`,
        ),
      })
      outputClosed = true
      void close()
      return
    }
    outboundBytes += bytes
    const next = outboundTail.then(async () => {
      try {
        if (options.writeFrame !== undefined) {
          await options.writeFrame(line)
        } else {
          if (output.destroyed || output.writableEnded) {
            throw new Error("Stdio output stream is closed.")
          }
          if (!output.write(Buffer.from(line, "utf8"))) {
            await once(output, "drain")
          }
        }
      } catch (error) {
        outputClosed = true
        reportOperationalFailure(reporter, {
          component: "stdio-transport",
          operation: "write",
          cause: error,
        })
        void close()
      } finally {
        outboundBytes = Math.max(0, outboundBytes - bytes)
      }
    })
    outboundTail = next.catch(() => {})
  }

  handle.onMessage((text) => {
    writeLine(text)
  })

  const dispatchLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine
    if (line.trim().length === 0) return
    if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
      writeLine(
        JSON.stringify({
          id: null,
          error: {
            code: PARSE_ERROR,
            message: `RPC frame exceeded ${maxLineBytes} bytes.`,
          },
        }),
      )
      return
    }
    handle.send(line)
  }

  const onData = (chunk: Buffer | string): void => {
    if (inputEnded) return
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk)
    let newlineIndex = buffer.indexOf("\n")
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex)
      buffer = buffer.slice(newlineIndex + 1)
      dispatchLine(line)
      if (inputEnded) return
      newlineIndex = buffer.indexOf("\n")
    }
    if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
      buffer = ""
      writeLine(
        JSON.stringify({
          id: null,
          error: {
            code: PARSE_ERROR,
            message: `RPC frame exceeded ${maxLineBytes} bytes.`,
          },
        }),
      )
    }
  }

  const onEnd = (): void => {
    if (!inputEnded) {
      inputEnded = true
      buffer += decoder.end()
      if (buffer.length > 0) {
        const trailing = buffer
        buffer = ""
        dispatchLine(trailing)
      }
    }
    void trackedClose()
  }

  const onInputError = (error: unknown): void => {
    inputEnded = true
    reportOperationalFailure(reporter, {
      component: "stdio-transport",
      operation: "read",
      cause: error,
    })
    void trackedClose()
  }

  const onOutputError = (error: unknown): void => {
    inputEnded = true
    outputClosed = true
    reportOperationalFailure(reporter, {
      component: "stdio-transport",
      operation: "output-error",
      cause: error,
    })
    void trackedClose()
  }

  input.on("data", onData)
  input.once("end", onEnd)
  input.once("close", onEnd)
  input.on("error", onInputError)
  output.on("error", onOutputError)
  input.resume()

  let resolveClosed: (() => void) | undefined
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  function close(): Promise<void> {
    if (closePromise !== undefined) return closePromise
    inputEnded = true
    input.off("data", onData)
    input.off("end", onEnd)
    input.off("close", onEnd)
    input.off("error", onInputError)
    output.off("error", onOutputError)
    closePromise = (async () => {
      try {
        await options.processor.closeConnection(handle.id)
      } catch (error) {
        reportOperationalFailure(reporter, {
          component: "stdio-transport",
          operation: "close-connection",
          cause: error,
        })
      }
      outputClosed = true
      await outboundTail
      await options.flushOutput?.().catch(() => {})
    })().finally(() => resolveClosed?.())
    return closePromise
  }

  const trackedClose = (): Promise<void> => close()

  return {
    connectionId: handle.id,
    closed,
    close: trackedClose,
  }
}
