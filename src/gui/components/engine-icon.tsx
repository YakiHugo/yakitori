import type { EngineDescriptor } from "../../protocol/engine.ts"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import antigravity from "../assets/engines/antigravity.svg"
import claude from "../assets/engines/claude.svg"
import codex from "../assets/engines/codex.png"
import cursor from "../assets/engines/cursor.svg"
import gemini from "../assets/engines/gemini.png"
import grok from "../assets/engines/grok.svg"
import opencode from "../assets/engines/opencode.svg"
import { cn } from "../lib/utils.ts"
import { YakitoriMascot } from "./yakitori-mascot.tsx"
import "./engine-icon.css"

export const engineBrandIcons = {
  antigravity,
  claude,
  codex,
  cursor,
  gemini,
  grok,
  opencode,
} as const

export type ExternalEngineBrand = keyof typeof engineBrandIcons
export type EngineBrand = "yakitori" | ExternalEngineBrand

export type EngineIdentity = Readonly<{
  id: string
  label: string
  kind: EngineDescriptor["kind"]
  googleSignIn?: boolean | undefined
}>

const brands = new Map<string, ExternalEngineBrand>([
  ["antigravity", "antigravity"],
  ["agy", "antigravity"],
  ["claude", "claude"],
  ["claudecode", "claude"],
  ["codex", "codex"],
  ["codexappserver", "codex"],
  ["codexcli", "codex"],
  ["cursor", "cursor"],
  ["cursoragent", "cursor"],
  ["gemini", "gemini"],
  ["geminicli", "gemini"],
  ["grok", "grok"],
  ["grokbuild", "grok"],
  ["grokcli", "grok"],
  ["opencode", "opencode"],
])

export function engineBrand(engine: EngineIdentity): EngineBrand | undefined {
  if (engine.kind === "native") return "yakitori"
  if (engine.googleSignIn) return "antigravity"
  for (const name of [engine.id, engine.label]) {
    const key = name
      .toLowerCase()
      .replace(/[\s_.-]/g, "")
      .replace(/acp$/, "")
    const brand = brands.get(key)
    if (brand) return brand
  }
}

export function engineInitial(
  engine: Pick<EngineIdentity, "id" | "label">,
): string {
  const source = engine.label.trim() || engine.id.trim()
  return Array.from(source)[0] ?? "?"
}

export function resolveEngineIdentity(
  engineId: string | undefined,
  engines: readonly EngineDescriptor[],
): EngineIdentity {
  if (engineId === undefined || engineId === "yakitori") {
    const native = engines.find((engine) => engine.kind === "native")
    return {
      id: native?.id ?? "yakitori",
      label: native?.label ?? "Yakitori",
      kind: "native",
    }
  }
  const descriptor = engines.find((engine) => engine.id === engineId)
  return {
    id: engineId,
    label: descriptor?.label ?? engineId,
    kind: descriptor?.kind ?? "acp",
    ...(descriptor?.googleSignIn ? { googleSignIn: true } : {}),
  }
}

export function sessionEngineIdentity(
  session: WorkbenchSession,
  engines: readonly EngineDescriptor[],
): EngineIdentity {
  return resolveEngineIdentity(
    "engineId" in session ? session.engineId : undefined,
    engines,
  )
}

export function EngineIcon({
  engine,
  title,
  className,
}: Readonly<{
  engine: EngineIdentity
  title?: string | undefined
  className?: string | undefined
}>) {
  const brand = engineBrand(engine)
  return (
    <span
      className={cn("engine-icon", className)}
      data-brand={brand}
      data-engine-id={engine.id}
      aria-hidden="true"
      title={title}
    >
      {brand === "yakitori" ? (
        <YakitoriMascot />
      ) : brand ? (
        <img src={engineBrandIcons[brand]} alt="" draggable={false} />
      ) : (
        <span className="engine-icon-initial">{engineInitial(engine)}</span>
      )}
    </span>
  )
}
