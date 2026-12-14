import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { conversationFindRanges } from "../../src/gui/components/conversation-find-text.ts"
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
  it("finds source text only when source is visible and ignores diagram SVG and controls", async () => {
    const user = userEvent.setup()
    const text = "```mermaid\nflowchart LR\nA[Mermaid]\n```"
    const { container, rerender } = render(<MarkdownView text={text} />)
    expect(conversationFindRanges(container, "Mermaid")).toHaveLength(1)
    await waitFor(() =>
      expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
    )
    expect(conversationFindRanges(container, "Mermaid")).toHaveLength(0)
    await user.click(
      screen.getByRole("button", { name: "Show Mermaid source" }),
    )
    expect(
      conversationFindRanges(container, "Mermaid").map((range) =>
        range.toString(),
      ),
    ).toEqual(["Mermaid"])
    pele.renderAsync.mockRejectedValueOnce(new Error("Parse error: Mermaid"))
    rerender(<MarkdownView text={"```mermaid\ninvalid Mermaid source\n```"} />)
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Parse error: Mermaid",
      ),
    )
    expect(
      conversationFindRanges(container, "Mermaid").map((range) =>
        range.toString(),
      ),
    ).toEqual(["Mermaid"])
  })

  it.each([
    { shape: "wide", width: 9600, height: 4800, fitted: 720, zoomed: 900 },
    { shape: "tall", width: 4800, height: 9600, fitted: 292, zoomed: 365 },
  ])("fits a $shape diagram inside the padded lightbox, resolves background and resets on reopen", async ({
    width,
    height,
    fitted,
    zoomed,
  }) => {
    const user = userEvent.setup()
    pele.renderAsync.mockResolvedValue({
      svg: svg
        .replace("640 240", `${width} ${height}`)
        .replace('width="640"', `width="${width}"`)
        .replace('height="240"', `height="${height}"`),
      width,
      height,
    })
    document.body.style.backgroundColor = "rgb(255, 255, 255)"
    const { container } = render(<MarkdownView text={markdown} />)
    await waitFor(() =>
      expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
    )
    await user.click(
      screen.getByRole("button", { name: "Expand Mermaid diagram" }),
    )
    const dialog = screen.getByRole("dialog", {
      name: "Preview Mermaid diagram",
    })
    expect(container.contains(dialog)).toBe(false)
    const expanded = within(dialog).getByRole("img", {
      name: "Mermaid diagram",
    })
    expect(decodeURIComponent(expanded.getAttribute("src") ?? "")).toContain(
      "background-color: rgb(255, 255, 255)",
    )
    Object.defineProperties(expanded, {
      naturalWidth: { value: width },
      naturalHeight: { value: height },
    })
    const viewport = expanded.parentElement
    if (!viewport) throw new Error("Missing preview viewport")
    Object.defineProperties(viewport, {
      clientWidth: { value: 800 },
      clientHeight: { value: 600 },
    })
    viewport.style.padding = "0px 40px 16px"
    fireEvent.load(expanded)
    expect(expanded.style.width).toBe(`${fitted}px`)
    await user.click(within(dialog).getByRole("button", { name: "Zoom in" }))
    expect(expanded.style.width).toBe(`${zoomed}px`)
    expect(expanded.style.maxWidth).toBe("none")
    await user.click(
      within(dialog).getByRole("button", { name: "Actual size" }),
    )
    expect(expanded.style.width).toBe(`${width}px`)
    await user.click(within(dialog).getByRole("button", { name: "Reset zoom" }))
    expect(expanded.style.width).toBe(`${fitted}px`)
    expect(conversationFindRanges(document.body, "Mermaid")).toHaveLength(0)
    fireEvent(dialog, new Event("cancel", { cancelable: true }))
    expect(screen.queryByRole("dialog")).toBeNull()
    await user.click(
      screen.getByRole("button", { name: "Expand Mermaid diagram" }),
    )
    expect(screen.getByRole("button", { name: "Reset zoom" }).textContent).toBe(
      "100%",
    )
    await user.click(screen.getByRole("button", { name: "Close preview" }))
    expect(screen.queryByRole("dialog")).toBeNull()
  })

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

  it("renders completed lines progressively while streaming, preserves the last valid frame on partial lines or errors, and settles immediately once the fence closes", async () => {
    vi.useFakeTimers()
    const frame1 = svg.replace("Start and Finish", "Step 1")
    const frame2 = svg.replace("Start and Finish", "Step 1 and Step 2")
    pele.renderAsync
      .mockResolvedValueOnce({
        // Header-only output has no visible primitives and stays as source.
        svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><g class="pele-nodes"></g></svg>',
        width: 16,
        height: 16,
      })
      .mockResolvedValueOnce({ svg: frame1, width: 640, height: 240 })
      .mockRejectedValueOnce(new Error("Unclosed subgraph"))
      .mockResolvedValueOnce({ svg: frame2, width: 640, height: 240 })

    const { container, rerender } = render(
      <MarkdownView text={"```mermaid\nflowchart LR\nA["} streaming />,
    )
    expect(container.querySelector("pre")?.textContent).toContain("A[")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350)
    })
    // Incomplete last line was stripped to header-only "flowchart LR", which has no
    // visible primitives, so source remains displayed without error or status.
    expect(pele.renderAsync).toHaveBeenCalledTimes(1)
    expect(pele.renderAsync).toHaveBeenLastCalledWith(
      "flowchart LR",
      expect.objectContaining({ links: false, images: false }),
    )
    expect(container.querySelector(".mermaid-diagram svg")).toBeNull()
    expect(screen.queryByRole("status")).toBeNull()

    // Complete first edge line -> renders live preview after debounce/interval.
    const step1 = "```mermaid\nflowchart LR\n  A[Step 1] --> B[Next]\n"
    rerender(<MarkdownView text={step1} streaming />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550)
    })
    expect(pele.renderAsync).toHaveBeenCalledTimes(2)
    expect(container.querySelector(".mermaid-diagram svg")?.textContent).toBe(
      "Step 1",
    )

    // Partial next line does not change completed lines -> skips redundant render.
    rerender(<MarkdownView text={`${step1}  B --> C[`} streaming />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600)
    })
    expect(pele.renderAsync).toHaveBeenCalledTimes(2)
    expect(container.querySelector(".mermaid-diagram svg")?.textContent).toBe(
      "Step 1",
    )

    // A completed but temporarily invalid line (e.g. open subgraph) keeps the
    // previous valid frame and suppresses errors while streaming.
    const openSubgraph = `${step1}  subgraph S\n`
    rerender(<MarkdownView text={openSubgraph} streaming />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(550)
    })
    expect(pele.renderAsync).toHaveBeenCalledTimes(3)
    expect(container.querySelector(".mermaid-diagram svg")?.textContent).toBe(
      "Step 1",
    )
    expect(screen.queryByRole("status")).toBeNull()

    // Closing the fence settles this diagram immediately even while later prose
    // is still streaming in the same message.
    const closed = `${openSubgraph}    B --> C[Step 2]\n  end\n\`\`\`\n\nExplaining…`
    rerender(<MarkdownView text={closed} streaming />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(pele.renderAsync).toHaveBeenCalledTimes(4)
    expect(container.querySelector(".mermaid-diagram svg")?.textContent).toBe(
      "Step 1 and Step 2",
    )

    // Ending message streaming with the same closed fence does not re-render.
    rerender(<MarkdownView text={closed} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(pele.renderAsync).toHaveBeenCalledTimes(4)
  })

  it("recognizes case-insensitive nested Mermaid fences but leaves ordinary code alone", async () => {
    const text =
      "> ~~~Mermaid title\n> sequenceDiagram\n> A->>B: Hello\n> ~~~\n\n```text\nmermaid\n```"
    const { container } = render(<MarkdownView text={text} />)
    await waitFor(() =>
      expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
    )
    expect(pele.renderAsync.mock.calls[0]?.[0]).toBe(
      "sequenceDiagram\nA->>B: Hello",
    )
    expect(container.querySelector("pre")?.textContent).toBe("mermaid\n")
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

  it("keeps the same inline SVG without re-rendering when the theme changes", async () => {
    const user = userEvent.setup()
    const { container } = render(<MarkdownView text={markdown} />)
    await waitFor(() =>
      expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
    )
    const before = container.querySelector(".mermaid-diagram svg")
    act(() => document.documentElement.classList.add("dark"))
    expect(container.querySelector(".mermaid-diagram svg")).toBe(before)
    expect(pele.renderAsync).toHaveBeenCalledTimes(1)
    await user.click(
      screen.getByRole("button", { name: "Show Mermaid source" }),
    )
    expect(container.querySelector(".mermaid-diagram svg")).toBeNull()
    expect(document.querySelector("pre")?.textContent).toBe(source)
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
