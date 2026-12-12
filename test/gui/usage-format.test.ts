import { expect, it } from "vitest"
import { usageFormat } from "../../src/gui/usage-format.ts"

it("formats recent project activity in minutes before falling back to hours and local dates", () => {
  const f = usageFormat("zh-CN")
  const ago = (iso: string) =>
    f.lastActive(iso, "2026-10-02T17:30:00Z", "Asia/Shanghai")
  expect(ago("2026-10-02T17:29:30Z")).toBe("刚刚")
  expect(ago("2026-10-02T17:25:00Z")).toMatch(/5\s*分钟前/)
  expect(ago("2026-10-02T16:30:00Z")).toMatch(/1\s*小时前/)
  expect(ago("2026-09-01T17:00:00Z")).toBe("9月2日")
  expect(f.date("2026-10-03")).toBe("2026年10月3日")
})
