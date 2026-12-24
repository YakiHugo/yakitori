import { CliError, EXIT_FAILED } from "../exit-codes.ts"

export async function runExecCommand(
  _args: readonly string[],
): Promise<number> {
  throw new CliError(
    "exec command is not yet implemented.",
    EXIT_FAILED,
    "not_implemented",
  )
}
