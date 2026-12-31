// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it } from "vitest"
import { DataPreview } from "../../src/gui/components/data-preview.tsx"

afterEach(cleanup)

it("keeps the last loaded row and column reachable together without mounting the entire table", () => {
  const headers = Array.from({ length: 85 }, (_, index) => `key${index}`).join(
    ",",
  )
  const emptyFields = ",".repeat(84)
  const content = `${headers}\n${`${emptyFields}zero\n`.repeat(510)}${emptyFields}penultimate\n`
  const { rerender } = render(
    <DataPreview kind="csv" content={content} truncated />,
  )
  const table = screen.getByRole("table")
  expect(table.querySelectorAll("td").length).toBeLessThan(2_000)
  fireEvent.click(screen.getByRole("button", { name: "Last rows" }))
  fireEvent.click(screen.getByRole("button", { name: "Last columns" }))
  expect(table.textContent).toContain("penultimate")
  rerender(
    <DataPreview
      kind="csv"
      content={`${content}${emptyFields}last`}
      truncated={false}
    />,
  )
  expect(screen.getByText("key84")).toBeTruthy()
  expect(screen.getByText("last").closest("tr")?.textContent).toContain("512")
})

it("waits for the end of a quoted TSV record across physical pages", () => {
  const content =
    '\ufeffid\tnote\r\n1\t"comma, tab\tand ""quotes"""\r\n2\t"multi\n'
  const { rerender } = render(
    <DataPreview kind="tsv" content={content} truncated />,
  )
  expect(screen.getByRole("table").textContent).toContain(
    'comma, tab\tand "quotes"',
  )
  expect(screen.getByRole("table").textContent).not.toContain("multi")
  rerender(
    <DataPreview
      kind="tsv"
      content={`${content}line"\n3\tdone`}
      truncated={false}
    />,
  )
  expect(screen.getByRole("table").textContent).toContain("multi\nline")
  expect(screen.getByText("done")).toBeTruthy()
})

it("keeps JSON Lines aligned by key across bad lines and defers the partial tail", () => {
  const content = [
    '{"name":"Ada","count":1}',
    '{"name":"cut…[line truncated]…off"}',
    "broken",
    '{"count":2,"name":"Lin","meta":{"ok":true}}',
    '{"name":"tail',
  ].join("\n")
  const { rerender } = render(
    <DataPreview kind="jsonl" content={content} truncated />,
  )
  const table = screen.getByRole("table")
  const row = screen.getByText("Lin").closest("tr")
  expect(Array.from(row?.cells ?? [], (cell) => cell.textContent)).toEqual([
    "4",
    "Lin",
    "2",
    '{"ok":true}',
  ])
  expect(table.textContent).toContain("broken")
  expect(table.textContent).toContain('{"name":"cut…[line truncated]…off"}')
  expect(table.textContent).not.toContain("tail")
  rerender(
    <DataPreview kind="jsonl" content={`${content}"}`} truncated={false} />,
  )
  expect(screen.getByText("tail")).toBeTruthy()
})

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
