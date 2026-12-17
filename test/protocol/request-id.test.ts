import { expect, it } from "vitest"
import { isRequestId } from "../../src/protocol/request-id.ts"

it("accepts bounded RPC request keys without allowing path or control characters", () => {
  for (const value of ["a", "Client.request:1-2_3", "a".repeat(128)])
    expect(isRequestId(value)).toBe(true)
  for (const value of ["", "_start", "a".repeat(129), "a/b", "a\n", "a b"])
    expect(isRequestId(value)).toBe(false)
})
