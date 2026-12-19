// @vitest-environment happy-dom
import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { DataPreview } from "../../src/gui/components/data-preview.tsx"

afterEach(cleanup)

it("surfaces malformed records and keeps only preceding valid rows in the table", () => {
  render(
    <DataPreview
      kind="csv"
      content={'name,amount\nAlice,10\nBob,"closed"suffix\nCarla,30'}
      truncated={false}
    />,
  )
  expect(screen.getByRole("table").textContent).toContain("Alice")
  expect(screen.getByRole("table").textContent).not.toContain("Bob")
  expect(screen.getByText(/Record 3 could not be parsed/)).toBeTruthy()
  expect(screen.getByText(/Bob,"closed"suffix/).textContent).toContain(
    "Carla,30",
  )
})

it("does not present a trailing partial CSV row as a complete record", () => {
  render(
    <DataPreview
      kind="csv"
      content={"name,amount\nAlice,10\nBob,3"}
      truncated
    />,
  )
  expect(screen.getByRole("table").textContent).toContain("Alice")
  expect(screen.getByRole("table").textContent).not.toContain("Bob")
  expect(screen.getByText("Incomplete final record")).toBeTruthy()
  expect(screen.getByText("Bob,3")).toBeTruthy()
  expect(screen.getByText(/Partial CSV content/)).toBeTruthy()
})

it("leaves shortened and unterminated CSV records visible as raw text", () => {
  const { rerender } = render(
    <DataPreview
      kind="csv"
      content={"name,note\nAda,ok\nBob,head…[line truncated]…tail\nEve,ok"}
      truncated
    />,
  )
  expect(screen.getByRole("table").textContent).toContain("Ada")
  expect(screen.getByRole("table").textContent).not.toContain("Bob")
  expect(screen.getByText(/source line was shortened/)).toBeTruthy()
  expect(screen.getByText(/Bob,head…\[line truncated\]…tail/)).toBeTruthy()

  rerender(
    <DataPreview
      kind="csv"
      content={'name,note\nAda,ok\nBob,"unfinished'}
      truncated={false}
    />,
  )
  expect(screen.getByText(/Unclosed quoted field/)).toBeTruthy()
  expect(screen.getByText('Bob,"unfinished')).toBeTruthy()
})
