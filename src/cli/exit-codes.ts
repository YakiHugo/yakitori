export const EXIT_OK = 0
export const EXIT_FAILED = 1
export const EXIT_USAGE = 2
export const EXIT_CONNECTION = 3
export const EXIT_TIMEOUT = 124
export const EXIT_SIGINT = 130
export const EXIT_SIGTERM = 143

export function signalExitCode(signal: NodeJS.Signals): number {
  if (signal === "SIGINT") return EXIT_SIGINT
  if (signal === "SIGTERM") return EXIT_SIGTERM
  return EXIT_FAILED
}

export class CliError extends Error {
  readonly exitCode: number
  readonly code: string

  constructor(
    message: string,
    exitCode: number,
    code: string,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = "CliError"
    this.exitCode = exitCode
    this.code = code
  }
}
