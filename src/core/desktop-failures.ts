// A compact checkpoint needs only the distinct machine codes. Bound host
// metadata to 4 KiB of identifiers even if a helper introduces new errors.
export const maxDesktopFailureCodes = 64
export const isDesktopFailureCode = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value)

const guardrailCodes = new Set([
  "user_input_active",
  "hotkey_blocked",
  "app_control_not_allowed",
  "permission_required",
  "screen_locked",
  "computer_cleanup_pending",
  "computer_input_unconfirmed",
  "computer_taken_over",
  "hover_cleanup_failed",
  "restoration_failed",
  "browser_cleanup_failed",
  "browser_cleanup_pending",
  "browser_input_unconfirmed",
  "browser_navigation_unconfirmed",
])

export function retainDesktopFailureCodes(codes: Iterable<string>): string[] {
  const retained = new Set<string>()
  for (const code of codes) {
    if (!isDesktopFailureCode(code)) continue
    retained.delete(code)
    retained.add(code)
    if (retained.size > maxDesktopFailureCodes) {
      for (const earliest of retained) {
        if (guardrailCodes.has(earliest)) continue
        retained.delete(earliest)
        break
      }
    }
  }
  return [...retained]
}
