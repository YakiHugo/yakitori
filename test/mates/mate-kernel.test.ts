import { describe, expect, it, onTestFinished } from "vitest"
import { YakitoriErrorCode } from "../../src/kernel/errors.ts"
import { createMateKernel } from "../../src/mates/mate-kernel.ts"
import { createSqliteMateStore } from "../../src/mates/sqlite-mate-store.ts"

function openMemoryMateStore() {
  const store = createSqliteMateStore(":memory:")
  onTestFinished(() => store.close())
  return store
}

describe("mate kernel", () => {
  it("validates bounded profile fields", async () => {
    const kernel = createMateKernel(openMemoryMateStore())

    await expect(
      kernel.createMate({ instructions: "", name: " ", role: "Builder" }),
    ).rejects.toMatchObject({
      code: YakitoriErrorCode.InvalidArgument,
      details: { field: "name" },
    })
    await expect(
      kernel.createMate({
        instructions: "x".repeat(32_001),
        name: "Momo",
        role: "Builder",
      }),
    ).rejects.toMatchObject({
      code: YakitoriErrorCode.InvalidArgument,
      details: { field: "instructions" },
    })
  })

  it("validates mate ids independently of the store adapter", async () => {
    const kernel = createMateKernel(openMemoryMateStore())

    await expect(
      kernel.readMate({ mateId: "../../outside" }),
    ).rejects.toMatchObject({
      code: YakitoriErrorCode.InvalidArgument,
      details: { mateId: "../../outside" },
    })
    await expect(
      kernel.listMates({ cursor: "../../outside" }),
    ).rejects.toMatchObject({
      code: YakitoriErrorCode.InvalidArgument,
      details: { mateId: "../../outside" },
    })
  })
})
