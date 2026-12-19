// @vitest-environment happy-dom
import { cleanup, render, screen, waitFor } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, expect, it, vi } from "vitest"
import { SidebarMenu } from "../../src/gui/components/sidebar-surfaces.tsx"
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("does not expose actions from a vanished or renamed submenu parent", async () => {
  const action = vi.fn()
  const view = render(
    <SidebarMenu
      label="Actions"
      items={[{ label: "Move", items: [{ label: "Old child", action }] }]}
    >
      {null}
    </SidebarMenu>,
  )
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Actions" }))
  await user.click(screen.getByRole("menuitem", { name: "Move" }))
  view.rerender(
    <SidebarMenu
      label="Actions"
      items={[
        { label: "Renamed parent", items: [{ label: "New child", action }] },
      ]}
    >
      {null}
    </SidebarMenu>,
  )
  expect(screen.queryByRole("menuitem", { name: "Old child" })).toBeNull()
  expect(screen.queryByRole("menuitem", { name: "New child" })).toBeNull()
  await user.click(screen.getByRole("menuitem", { name: "Renamed parent" }))
  expect(screen.getByRole("menuitem", { name: "New child" })).toBeDefined()
  expect(action).not.toHaveBeenCalled()
})

it("keeps keyboard dismissal available if the focused live submenu item is deleted", async () => {
  const action = vi.fn()
  const view = render(
    <SidebarMenu
      label="Actions"
      items={[
        {
          label: "Move",
          items: [
            { label: "All sessions", action },
            { label: "Deleted section", action },
          ],
        },
      ]}
    >
      {null}
    </SidebarMenu>,
  )
  const user = userEvent.setup()
  await user.click(screen.getByRole("button", { name: "Actions" }))
  await user.click(screen.getByRole("menuitem", { name: "Move" }))
  screen.getByRole("menuitem", { name: "Deleted section" }).focus()
  expect(document.activeElement?.textContent).toBe("Deleted section")
  view.rerender(
    <SidebarMenu
      label="Actions"
      items={[{ label: "Move", items: [{ label: "All sessions", action }] }]}
    >
      {null}
    </SidebarMenu>,
  )
  expect(screen.queryByRole("menuitem", { name: "Deleted section" })).toBeNull()
  await user.keyboard("{Escape}")
  await waitFor(() =>
    expect(screen.queryByRole("menu", { name: "Actions" })).toBeNull(),
  )
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Actions" }),
  )
})
it("returns focus to a surviving parent when the live submenu becomes empty", async () => {
  const action = vi.fn()
  const user = userEvent.setup()
  const view = render(
    <SidebarMenu
      label="Actions"
      items={[{ label: "Move", items: [{ label: "Only child", action }] }]}
    >
      {null}
    </SidebarMenu>,
  )
  await user.click(screen.getByRole("button", { name: "Actions" }))
  await user.click(screen.getByRole("menuitem", { name: "Move" }))
  view.rerender(
    <SidebarMenu label="Actions" items={[{ label: "Move", items: [] }]}>
      {null}
    </SidebarMenu>,
  )
  expect(document.activeElement).toBe(
    screen.getByRole("menuitem", { name: "Move" }),
  )
  await user.keyboard("{Escape}")
  await waitFor(() =>
    expect(screen.queryByRole("menu", { name: "Actions" })).toBeNull(),
  )
})
