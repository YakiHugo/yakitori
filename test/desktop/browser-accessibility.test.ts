import { expect, it } from "vitest"
import { browserAccessibility } from "../../src/desktop/browser-accessibility.ts"

const document = {
  frameId: "main",
  documentId: "page",
  url: "https://example.test/",
}

function node(
  id: number,
  role: string,
  name: string,
  parent?: number,
  state: Record<string, boolean | string> = {},
) {
  return {
    nodeId: String(id),
    backendDOMNodeId: id,
    role: { value: role },
    name: { value: name },
    ...(parent ? { parentId: String(parent) } : {}),
    properties: Object.entries(state).map(([name, value]) => ({
      name,
      value: { value },
    })),
  }
}

it("keeps late actions, the focused field and a dialog with its invalid field in reading order", () => {
  const links = Array.from({ length: 1200 }, (_, i) => [
    node(100 + i, "link", `Page ${i}`, 2),
    node(2000 + i, "StaticText", `Page ${i}`, 100 + i),
  ]).flat()
  const result = browserAccessibility(
    {
      nodes: [
        node(1, "RootWebArea", "Settings"),
        node(2, "navigation", "Sections", 1),
        ...links,
        node(3, "button", "Apply", 1),
        node(4, "dialog", "Confirm", 1),
        node(5, "textbox", "Email", 4, { invalid: "true" }),
        node(6, "link", "Correct entry", 4),
        node(7, "button", "Save", 4),
        node(8, "link", "More help", 1, { focused: true }),
      ],
    },
    document,
    (id) => `e${id}`,
  )
  expect(result.truncated).toBe(true)
  expect(result.nodes.length).toBeLessThanOrEqual(1000)
  expect(result.nodes.slice(-6).map((row) => row.name)).toEqual([
    "Apply",
    "Confirm",
    "Email",
    "Correct entry",
    "Save",
    "More help",
  ])
  expect(result.outline).toContain('[e5] textbox "Email" invalid="true"')
  expect(result.outline).toContain('[e8] link "More help" focused=true')
  expect(result.references.get("e7")?.backendNodeId).toBe(7)
  expect(result.references.has("e1299")).toBe(false)
  expect(result.outline).toContain(
    `(${1202 - result.nodes.filter((row) => row.role === "link").length} interactive)`,
  )
})

it("budgets the omission hint with multibyte text and points to an expandable region", () => {
  const sections = [1, 2].flatMap((id) => [
    node(id, "region", `Section ${id}`),
    ...Array.from({ length: 90 }, (_, i) =>
      node(id * 100 + i, "link", `${"字".repeat(145)}${i}`, id),
    ),
  ])
  const result = browserAccessibility(
    { nodes: sections },
    document,
    (id) => `e${id}`,
    { interactiveOnly: true },
  )
  expect(result.truncated).toBe(true)
  expect(
    Buffer.byteLength(JSON.stringify(result.nodes)) +
      Buffer.byteLength(result.outline),
  ).toBeLessThanOrEqual(128 * 1024)
  const ref = result.outline.match(/scopeRef=(e\d+)/)?.[1]
  expect(ref).toBeDefined()
  const region = result.references.get(ref ?? "")
  if (!region)
    throw new Error("A truncation hint must refer to a visible container.")
  const scoped = browserAccessibility(
    { nodes: sections },
    document,
    (id) => `e${id}`,
    { scopeBackendId: region.backendNodeId, interactiveOnly: true },
  )
  expect(scoped.truncated).toBe(false)
  expect(scoped.nodes).toHaveLength(91)
  expect(scoped.nodes.at(-1)?.name).toMatch(/字89$/)
  expect(result.references.has(String(scoped.nodes.at(-1)?.ref))).toBe(false)
})

it("never suggests repeating the same scope or emits references for omitted controls", () => {
  const result = browserAccessibility(
    {
      nodes: [
        node(1, "group", "Choose"),
        ...Array.from({ length: 1100 }, (_, i) =>
          node(i + 2, "checkbox", "Option", 1),
        ),
        node(1200, "checkbox", "Invalid", 1, { invalid: true }),
      ],
    },
    document,
    (id) => `e${id}`,
    { interactiveOnly: true, scopeBackendId: 1 },
  )
  expect(result.outline).toContain('[e1200] checkbox "Invalid" invalid=true')
  expect(result.outline).not.toContain("scopeRef=e1")
  expect(result.outline).toContain("nodes omitted")
  expect(result.references.size).toBe(result.nodes.length)
  expect(result.references.has("e1101")).toBe(false)
})
