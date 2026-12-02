import { expect } from "@playwright/test"
import type { AppRpcClient } from "../../src/gui/lib/rpc-client.ts"

export async function selectAntigravityTestModel(
  client: AppRpcClient,
  sessionId: string,
): Promise<void> {
  const model = process.env.YAKITORI_TEST_AGY_MODEL
  if (!model) return
  expect(
    await client.request("engineSession/configure", {
      sessionId,
      configId: "model",
      value: model,
    }),
    `Antigravity must accept the requested session model ${model}`,
  ).toBe(true)
}
