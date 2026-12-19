// @vitest-environment happy-dom
import { cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { SourceCode } from "../../src/gui/components/source-code.tsx"

afterEach(cleanup)

it("renders HTML and script syntax as literal source before and after highlighting", async () => {
  const code =
    '<script>window.injected = true</script>\n<img src=x onerror="alert(1)">\n<&>'
  const { container } = render(<SourceCode code={code} path="example.html" />)
  expect(container.querySelector("script, img")).toBeNull()
  await waitFor(() =>
    expect(container.querySelector(".source-code-token")).not.toBeNull(),
  )
  expect(container.querySelector("script, img")).toBeNull()
  expect(
    [...container.querySelectorAll(".source-code-content")].map(
      (cell) => cell.textContent,
    ),
  ).toEqual([
    "<script>window.injected = true</script>",
    '<img src=x onerror="alert(1)">',
    "<&>",
  ])
})
