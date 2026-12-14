import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { MarkdownView } from "../../src/gui/components/markdown.tsx"

afterEach(cleanup)

// Use the real lazy-loaded Pele renderer here. DOM lifecycle and streaming
// pacing tests use a controllable renderer; full Chromium layout and lightbox
// zoom belong to the browser lane.
it("renders valid Mermaid syntax and shows real parser failures alongside source", async () => {
  const valid = "flowchart LR\nA[Start] --> B[Finish]"
  const { container, rerender } = render(
    <MarkdownView text={`\`\`\`mermaid\n${valid}\n\`\`\``} />,
  )
  await waitFor(() =>
    expect(container.querySelector(".mermaid-diagram svg")).not.toBeNull(),
  )
  const svg = container.querySelector(".mermaid-diagram svg")
  expect(svg?.textContent).toContain("Start")
  expect(svg?.textContent).toContain("Finish")

  const invalid = "flowchart LR\nA[unfinished"
  rerender(<MarkdownView text={`\`\`\`mermaid\n${invalid}\n\`\`\``} />)
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toContain(
      "Could not render Mermaid diagram.",
    ),
  )
  expect(screen.getByRole("status").textContent).toMatch(/Parse error/i)
  expect(container.querySelector("pre")?.textContent).toBe(`${invalid}\n`)
  expect(container.querySelector(".mermaid-diagram svg")).toBeNull()
})
