// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ToolResultParts } from "../../src/gui/components/cells/tool-result-parts.tsx"

const originalDesktop = window.yakitoriDesktop
afterEach(() => {
  cleanup()
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: originalDesktop,
  })
  vi.restoreAllMocks()
})
const document = {
  type: "document" as const,
  mediaType: "application/pdf" as const,
  name: "report.pdf",
  sizeBytes: 100,
  file: { rolloutId: "rollout_1", path: "tools/call_1/report.pdf" },
}

describe("ordered tool result presentation", () => {
  it("uses the browser opener with opener isolation outside Electron", () => {
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: undefined,
    })
    const open = vi.spyOn(window, "open").mockReturnValue(null)
    render(
      <ToolResultParts
        parts={[document]}
        toolCallId="call_1"
        apiBase="http://localhost:1234/"
      />,
    )
    expect(
      fireEvent.click(
        screen.getByRole("link", { name: "Open PDF: report.pdf" }),
      ),
    ).toBe(false)
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "http://localhost:1234/rollouts/rollout_1/assets/tools/call_1/report.pdf",
      "_blank",
      "noopener,noreferrer",
    )
  })

  it("shows an unavailable label for invalid asset references rather than creating a navigation", () => {
    render(
      <ToolResultParts
        parts={[
          {
            ...document,
            file: { rolloutId: "rollout_1", path: "tools/../../settings" },
          },
        ]}
        toolCallId="call_1"
        apiBase="http://localhost:1234/"
      />,
    )
    expect(screen.queryByRole("link")).toBeNull()
    expect(screen.getByText("PDF preview unavailable")).toBeTruthy()
  })
})
