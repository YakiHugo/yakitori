// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"

beforeEach(() => {
  useWorkspaceStore.setState({
    tabs: [],
    sessionId: undefined,
    presentationBySession: {
      "": { open: false, expanded: false, activeId: undefined },
    },
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  useWorkspaceStore.setState({
    tabs: [],
    sessionId: undefined,
    presentationBySession: {
      "": { open: false, expanded: false, activeId: undefined },
    },
  })
  Object.defineProperty(window, "yakitoriDesktop", {
    configurable: true,
    value: undefined,
  })
})

describe("links", () => {
  it("opens web links in workspace browser tabs", async () => {
    const openUrl = vi.fn(async () => {})
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: { openUrl },
    })
    const user = userEvent.setup()
    render(<MarkdownView text="See [the docs](https://example.com/docs)." />)

    await user.click(screen.getByRole("link", { name: "the docs" }))
    expect(openUrl).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().tabs).toEqual([
      expect.objectContaining({
        kind: "browser",
        initialUrl: "https://example.com/docs",
      }),
    ])
  })

  it("opens files alongside the conversation and uses the editor on modifier click", async () => {
    const openFile = vi.fn(async () => {})
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: { openFile },
    })
    const user = userEvent.setup()
    render(
      <MarkdownView
        text="See [the store](src/core/session.ts:1037)."
        workspaceRoot="/workspaces/app"
      />,
    )

    await user.click(screen.getByRole("link", { name: "the store" }))
    expect(openFile).not.toHaveBeenCalled()
    expect(useWorkspaceStore.getState().tabs).toEqual([
      expect.objectContaining({
        kind: "file",
        path: "src/core/session.ts",
        cwd: "/workspaces/app",
      }),
    ])
    await user.keyboard("{Control>}")
    await user.click(screen.getByRole("link", { name: "the store" }))
    await user.keyboard("{/Control}")
    expect(openFile).toHaveBeenCalledWith({
      path: "src/core/session.ts",
      line: 1037,
      workspaceRoot: "/workspaces/app",
    })
  })

  it("resolves document links from the file directory before opening a preview", async () => {
    const user = userEvent.setup()
    render(
      <MarkdownView
        text="[Parent](../README.md) and [Sibling](./usage.md)"
        workspaceRoot="/repo"
        documentPath="/repo/docs/guide.md"
      />,
    )
    await user.click(screen.getByRole("link", { name: "Parent" }))
    await user.click(screen.getByRole("link", { name: "Sibling" }))
    expect(useWorkspaceStore.getState().tabs).toEqual([
      expect.objectContaining({
        kind: "file",
        path: "README.md",
        cwd: "/repo",
      }),
      expect.objectContaining({
        kind: "file",
        path: "usage.md",
        cwd: "/repo/docs",
      }),
    ])
  })

  it("never opens non-http scheme links", async () => {
    const openUrl = vi.fn(async () => {})
    Object.defineProperty(window, "yakitoriDesktop", {
      configurable: true,
      value: { openUrl },
    })
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null)
    const user = userEvent.setup()
    render(
      <MarkdownView text="[click](javascript:alert(1)) and [mail](mailto:a@b.c) and [phone](tel:123)" />,
    )

    // react-markdown strips the javascript: href, so it renders without a
    // link role at all; only the mailto: anchor is clickable.
    expect(screen.getByText("phone").getAttribute("href")).toBeNull()
    const links = screen.getAllByRole("link")
    expect(links).toHaveLength(1)
    await user.click(links[0] as HTMLElement)
    expect(openUrl).not.toHaveBeenCalled()
    expect(openSpy).not.toHaveBeenCalled()
    expect(window.location.href).toContain("http://localhost:3000/")
    const inert = screen.getByText("click")
    expect(inert.getAttribute("href")).toBeNull()
    await user.click(inert)
    expect(openUrl).not.toHaveBeenCalled()
  })
})

describe("CJK and math", () => {
  it.each([
    true,
    false,
  ])("keeps ranges literal and requires double tildes for strikethrough (streaming=%s)", (streaming) => {
    const { container } = render(
      <MarkdownView
        text="约 800~1600 元，800~1000 蓬，~~已售罄~~"
        streaming={streaming}
      />,
    )
    expect(container.textContent).toBe("约 800~1600 元，800~1000 蓬，已售罄")
    expect(
      Array.from(container.querySelectorAll("del"), (node) => node.textContent),
    ).toEqual(["已售罄"])
  })
})

describe("raw HTML trust boundaries", () => {
  const text = '<span data-local-html="trusted">local HTML</span>'

  it("keeps model HTML as text by default", () => {
    const { container } = render(<MarkdownView text={text} />)
    expect(container.querySelector("[data-local-html]")).toBeNull()
    expect(container.textContent).toContain(text)
  })

  it("removes scripts and event handlers from trusted document HTML", () => {
    const { container } = render(
      <MarkdownView
        text={`${text}<script>alert("no")</script><span onclick="alert('no')">safe</span>`}
        allowRawHtml
      />,
    )
    expect(container.querySelector("script")).toBeNull()
    expect(container.querySelector("[onclick]")).toBeNull()
    expect(container.textContent).toContain("safe")
  })
})
