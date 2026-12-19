import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"

const pele = vi.hoisted(() => ({
  renderAsync:
    vi.fn<
      (
        source: string,
        options?: Record<string, unknown>,
      ) => Promise<{ svg: string; width: number; height: number }>
    >(),
}))
vi.mock("pele/lazy", () => pele)

const source = "flowchart LR\n  A[Start] --> B[Finish]\n"
const markdown = `\`\`\`mermaid\n${source}\`\`\``
const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" class="pele pele-flowchart" viewBox="0 0 640 240" width="640" height="240" style="--_bg:var(--pele-bg,#fff);--_fg:var(--pele-fg,#1f1f1f)"><g class="pele-nodes"><g class="pele-node"><rect width="80" height="40"/><text class="pele-label">Start and Finish</text></g></g></svg>'

beforeEach(() => {
  pele.renderAsync
    .mockReset()
    .mockResolvedValue({ svg, width: 640, height: 240 })
  document.documentElement.classList.remove("dark")
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  document.body.style.backgroundColor = ""
})

describe("Mermaid markdown", () => {
  it("sanitizes inline SVG output, strips unsafe markup and keeps copyable source accessible", async () => {
    const user = userEvent.setup()
    const clipboard = vi.spyOn(navigator.clipboard, "writeText")
    pele.renderAsync.mockResolvedValueOnce({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 80" onclick="alert(1)"><g class="pele-node"><rect width="80" height="40"/><text>Start and Finish</text></g><script>alert(1)</script><a href="https://evil.test"><text>Link</text></a><image href="https://evil.test/x.png"/></svg>',
      width: 200,
      height: 80,
    })
    const { container } = render(<MarkdownView text={markdown} />)
    await waitFor(() =>
      expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
    )
    const renderedSvg = container.querySelector(".mermaid-diagram svg")
    expect(renderedSvg?.textContent).toContain("Start and Finish")
    expect(
      renderedSvg?.querySelector("script,a,image,foreignObject,style"),
    ).toBeNull()
    expect(renderedSvg?.getAttribute("onclick")).toBeNull()

    await user.click(
      screen.getByRole("button", { name: "Copy Mermaid source" }),
    )
    expect(clipboard).toHaveBeenCalledWith(source)
    await user.click(
      screen.getByRole("button", { name: "Show Mermaid source" }),
    )
    expect(container.querySelector(".mermaid-diagram svg")).toBeNull()
    expect(
      screen.queryByRole("button", { name: "Expand Mermaid diagram" }),
    ).toBeNull()
    expect(document.querySelector("pre")?.textContent).toBe(source)
    await user.click(
      screen.getByRole("button", { name: "Show Mermaid diagram" }),
    )
    expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull()
    expect(pele.renderAsync).toHaveBeenCalledTimes(1)
  })

  it("keeps failed diagram source visible and allows a later attempt to recover", async () => {
    const user = userEvent.setup()
    pele.renderAsync.mockRejectedValueOnce(new Error("Parse error on line 2"))
    const { container } = render(<MarkdownView text={markdown} />)
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Could not render Mermaid diagram. Parse error on line 2",
      ),
    )
    expect(container.querySelector("pre")?.textContent).toBe(source)
    expect(container.querySelector(".mermaid-diagram svg")).toBeNull()
    await user.click(screen.getByRole("button", { name: "Retry diagram" }))
    await waitFor(() =>
      expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
    )
    expect(screen.queryByRole("status")).toBeNull()
  })

  it("ignores stale asynchronous results when the diagram source changes", async () => {
    const pending = Promise.withResolvers<{
      svg: string
      width: number
      height: number
    }>()
    pele.renderAsync.mockReturnValueOnce(pending.promise)
    const { container, rerender } = render(<MarkdownView text={markdown} />)
    await waitFor(() => expect(pele.renderAsync).toHaveBeenCalledTimes(1))
    rerender(
      <MarkdownView
        text={"```mermaid\nsequenceDiagram\nA->>B: Latest"}
        streaming
      />,
    )
    await act(async () => pending.resolve({ svg, width: 640, height: 240 }))
    expect(container.querySelector(".mermaid-diagram svg")).toBeNull()
    expect(container.querySelector("pre")?.textContent).toContain("Latest")
    expect(container.textContent).not.toContain("Start")
  })
})
