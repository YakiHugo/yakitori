// @vitest-environment happy-dom
import { cleanup, render, screen, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  engineBrand,
  resolveEngineIdentity,
} from "../../src/gui/components/engine-icon.tsx"
import { EngineSessionHeading } from "../../src/gui/components/engine-session.tsx"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import {
  initialEngineState,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { createInitialSidebarState } from "../../src/gui/store/sidebar-store.ts"
import type { EngineDescriptor } from "../../src/protocol/engine.ts"
import type {
  WorkbenchExternalSession,
  WorkbenchSession,
} from "../../src/protocol/workbench.ts"

const capabilities: EngineDescriptor["capabilities"] = {
  resume: true,
  load: true,
  list: true,
  fork: false,
  steer: false,
  queue: false,
  subagents: false,
}

const antigravityEngine: EngineDescriptor = {
  id: "antigravity",
  label: "Antigravity",
  kind: "acp",
  googleSignIn: true,
  available: true,
  capabilities,
}

const customEngine: EngineDescriptor = {
  id: "my-agent",
  label: "Mochi Agent",
  kind: "acp",
  available: true,
  capabilities,
}

const nativeEngine: EngineDescriptor = {
  id: "yakitori",
  label: "Yakitori",
  kind: "native",
  available: true,
  capabilities,
}

beforeEach(() => {
  useSessionStore.setState(createInitialSessionState())
  useSidebarStore.setState(createInitialSidebarState())
  useEngineStore.setState(initialEngineState, true)
})

afterEach(cleanup)

describe("engine icon branding", () => {
  it("resolves known brands by kind, googleSignIn, id or label and leaves unknown engines unbranded", () => {
    expect(engineBrand(nativeEngine)).toBe("yakitori")
    expect(
      engineBrand({
        id: "corp-agy",
        label: "Internal",
        kind: "acp",
        googleSignIn: true,
      }),
    ).toBe("antigravity")
    expect(
      engineBrand({ id: "claude-code", label: "Custom", kind: "acp" }),
    ).toBe("claude")
    expect(
      engineBrand({ id: "custom", label: "Codex CLI", kind: "acp" }),
    ).toBe("codex")
    expect(
      engineBrand({ id: "gemini-acp", label: "Gemini", kind: "acp" }),
    ).toBe("gemini")
    expect(
      engineBrand({ id: "grok", label: "Custom", kind: "acp" }),
    ).toBe("grok")
    expect(
      engineBrand({ id: "custom", label: "Grok Build", kind: "acp" }),
    ).toBe("grok")
    expect(
      engineBrand({ id: "opencode", label: "OpenCode", kind: "acp" }),
    ).toBe("opencode")
    expect(engineBrand(customEngine)).toBeUndefined()
    expect(resolveEngineIdentity("codex", [])).toEqual({
      id: "codex",
      label: "codex",
      kind: "acp",
    })
  })

  it("renders engine icons instead of text badges for both native and external sidebar rows", () => {
    const sessions: WorkbenchSession[] = [
      {
        id: "native_1",
        rolloutId: "rollout_1",
        conversationId: "native_1",
        seq: 1,
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
        title: "Native chat",
      },
      {
        id: "ext_agy",
        engineId: "antigravity",
        workingDirectory: "/workspace",
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
        title: "Android Phone layout",
      } satisfies WorkbenchExternalSession,
      {
        id: "ext_custom",
        engineId: "my-agent",
        workingDirectory: "/workspace",
        createdAt: "2026-12-13T00:00:00Z",
        updatedAt: "2026-12-13T00:00:00Z",
        title: "Custom agent task",
      } satisfies WorkbenchExternalSession,
    ]
    useEngineStore.setState({
      engines: [nativeEngine, antigravityEngine, customEngine],
    })
    useSidebarStore.setState({
      sessionsByProject: { "": { sessions } },
    })

    render(<SessionItems />)

    const nativeButton = screen.getByRole("button", { name: "Native chat" })
    const nativeIcon = nativeButton.querySelector(".sidebar-session-engine")
    expect(nativeIcon?.getAttribute("data-brand")).toBe("yakitori")
    expect(nativeIcon?.getAttribute("title")).toBe("Yakitori")
    expect(nativeIcon?.querySelector(".yakitori-mascot")).not.toBeNull()

    const agyButton = screen.getByRole("button", {
      name: "Android Phone layout",
    })
    const agyIcon = agyButton.querySelector(".sidebar-session-engine")
    expect(agyIcon?.getAttribute("data-brand")).toBe("antigravity")
    expect(agyIcon?.getAttribute("title")).toBe("Antigravity")
    expect(agyIcon?.querySelector("img")).not.toBeNull()
    expect(within(agyButton).queryByText("Antigravity")).toBeNull()

    const customButton = screen.getByRole("button", {
      name: "Custom agent task",
    })
    const customIcon = customButton.querySelector(".sidebar-session-engine")
    expect(customIcon?.getAttribute("data-brand")).toBeNull()
    expect(customIcon?.getAttribute("title")).toBe("Mochi Agent")
    expect(customIcon?.querySelector(".engine-icon-initial")?.textContent).toBe(
      "M",
    )
  })

  it("shows only the engine icon before the title in the external window heading", () => {
    useEngineStore.setState({
      engineId: "antigravity",
      sessionId: "ext_agy",
      engines: [nativeEngine, antigravityEngine],
      sessions: [
        {
          id: "ext_agy",
          engineId: "antigravity",
          cwd: "/workspace",
          createdAt: 1,
          updatedAt: 1,
          title: "Android Phone layout",
        },
      ],
    })

    const { container } = render(<EngineSessionHeading />)

    const title = screen.getByRole("heading", { name: "Android Phone layout" })
    const icon = container.querySelector(
      '.window-session-heading .window-engine-icon[data-brand="antigravity"]',
    )
    expect(icon).not.toBeNull()
    expect(icon?.getAttribute("title")).toBe("Antigravity")
    expect(icon?.querySelector("img")).not.toBeNull()
    expect(
      (icon?.compareDocumentPosition(title) ?? 0) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0)
    expect(screen.queryByText("Antigravity")).toBeNull()
  })
})
