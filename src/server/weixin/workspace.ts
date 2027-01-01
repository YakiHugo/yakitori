import { createHash } from "node:crypto"
import { realpath } from "node:fs/promises"
import { isAbsolute, relative, sep } from "node:path"
import type { ThreadStore } from "../../core/thread-store.ts"
import {
  isAcpEffortControl,
  isAcpModelControl,
} from "../../protocol/acp-config.ts"
import type { ModelSelection } from "../../protocol/event-primitives.ts"
import type { WeixinPolicy, WeixinTarget } from "../../protocol/weixin.ts"
import { ConfigurationError } from "../config-errors.ts"
import type { EngineRegistry } from "../engine-registry.ts"
import type { createModelRouter } from "../model-router.ts"
import type { ServerHandlers } from "../session-handler-contract.ts"
import type { Project, ProjectStore } from "../sqlite-project-store.ts"
import { WeixinMessageItemType } from "./ilink-client.ts"
import type { WeixinInboxRecord, WeixinStore } from "./weixin-store.ts"

export type WorkspaceOptions = Readonly<{
  workspace: string
  engines: EngineRegistry
  projectStore: Pick<ProjectStore, "readProject">
  handlers: Pick<ServerHandlers, "readSidebar" | "listWorkbench">
  threadStore: ThreadStore
  readDefaultModel: () => Promise<ModelSelection | undefined>
  modelRouter: Pick<
    ReturnType<typeof createModelRouter>,
    "refresh" | "nativeModels" | "preview"
  >
}>

const native = { engineId: "yakitori" }

// A list can reorder while the owner is replying. Never resolve a displayed
// ordinal against a fresh query. Ambiguous names and hashes require a retry.
function key(id: string) {
  return createHash("sha256").update(id).digest("hex").slice(0, 8)
}

function choose<T extends { id: string; name: string }>(
  items: readonly T[],
  text: string,
) {
  const matches = items.filter(
    (item) => item.name === text || key(item.id) === text,
  )
  return matches.length === 1 ? matches[0] : undefined
}

async function contains(project: Project, cwd: string | undefined) {
  if (!cwd) return false
  const resolved = await realpath(cwd).catch(() => undefined)
  if (!resolved) return false
  for (const root of project.roots) {
    const dir = await realpath(root).catch(() => undefined)
    if (!dir) continue
    const path = relative(dir, resolved)
    if (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
      return true
  }
  return false
}

function candidates(policy: WeixinPolicy, projectId?: string) {
  const primary =
    policy.projects.find((p) => p.projectId === projectId)?.primary ??
    policy.primary
  return [primary, ...policy.allowedTargets]
}

function targetKey(target: WeixinTarget) {
  return JSON.stringify([target.engineId, target.model, target.reasoningEffort])
}

export class WeixinWorkspace {
  private readonly store: WeixinStore
  private readonly options: WorkspaceOptions

  constructor(store: WeixinStore, options: WorkspaceOptions) {
    this.store = store
    this.options = options
  }

  accountSettings(boundId?: string) {
    const { policy } = this.store.workspace()
    const external = boundId && this.options.engines.sessionSummary(boundId)
    return {
      ...(policy && { policy }),
      ...(external && { boundEngineId: external.engineId }),
    }
  }

  delegationTargets() {
    const { policy, projectId } = this.store.workspace()
    return policy?.allowDelegation ? candidates(policy, projectId) : []
  }

  async setPolicy(policy: WeixinPolicy, boundId: string | undefined) {
    const { projectId: currentProjectId } = this.store.workspace()
    let selected: Project | undefined
    for (const { projectId } of policy.projects) {
      const project = await this.options.projectStore.readProject(projectId)
      if (!project?.roots.length)
        throw new ConfigurationError(
          "Choose an existing project with a working directory.",
        )
      if (!selected || projectId === currentProjectId) selected = project
    }
    const engines = this.options.engines.engines()
    for (const target of [
      policy.primary,
      ...policy.allowedTargets,
      ...policy.projects.flatMap((p) => (p.primary ? [p.primary] : [])),
    ]) {
      if (
        target.engineId !== "yakitori" &&
        !engines.some((e) => e.id === target.engineId)
      )
        throw new ConfigurationError("Unknown WeChat engine.")
    }
    const retainedId =
      boundId &&
      selected?.id === currentProjectId &&
      (await this.eligibleSession(boundId, policy, selected))
        ? boundId
        : undefined
    this.store.setPolicy(policy, selected?.id, retainedId)
  }

  async project() {
    const { projectId, policy } = this.store.workspace()
    if (!projectId && !policy?.projects.length) return undefined
    if (projectId && policy?.projects.some((p) => p.projectId === projectId)) {
      const project = await this.options.projectStore.readProject(projectId)
      if (project?.roots.length) return project
    }
    throw new ConfigurationError("WeChat project unavailable.")
  }

  async projectCommand(arg: string) {
    const { policy, projectId } = this.store.workspace()
    const projects: Project[] = []
    for (const entry of policy?.projects ?? []) {
      const project = await this.options.projectStore.readProject(
        entry.projectId,
      )
      if (project?.roots.length) projects.push(project)
    }
    if (!projects.length)
      return "当前使用默认工作目录。可在桌面端为微信开放项目。"
    if (!arg)
      return [
        "发送 /project 名称或编号",
        ...projects.map(
          (p) =>
            `${p.id === projectId ? "当前 · " : ""}${p.name}  ${key(p.id)}`,
        ),
      ].join("\n")
    const project = choose(projects, arg)
    if (!project) return "未找到唯一项目。请发送 /project 查看项目编号。"
    if (project.id !== projectId) this.store.selectProject(project.id)
    return `${project.name}\n${await this.sessionCommand("")}`
  }

  private async conversations() {
    const project = await this.project()
    const { policy } = this.store.workspace()
    const items: { id: string; name: string; updatedAt: Date }[] = []
    let cursor: string | undefined
    do {
      const result = await this.options.handlers.listWorkbench({
        ...(project
          ? { projectId: project.id }
          : { workingDirectory: this.options.workspace }),
        ...(cursor ? { cursor } : {}),
        archived: false,
      })
      if (!result.ok) throw new Error(result.error.message)
      for (const session of result.value.sessions) {
        if (session.placement === "side" || session.archived) continue
        const engineId = "engineId" in session ? session.engineId : "yakitori"
        if (!this.allowed(session.id, engineId, project?.id, policy)) continue
        if (project && !(await contains(project, session.workingDirectory)))
          continue
        items.push({
          id: session.id,
          name: session.title?.replace(/\s+/g, " ").trim() || "未命名会话",
          updatedAt: new Date(session.updatedAt),
        })
      }
      cursor = result.value.nextCursor
    } while (cursor)
    return items
  }

  async resume(text: string, sentAt: string) {
    const sessions = await this.conversations()
    const title = /^继续「([^」]+)」/.exec(text)?.[1]
    const yesterday = new Date(sentAt)
    yesterday.setDate(yesterday.getDate() - 1)
    const matches = sessions.filter((s) =>
      title
        ? s.name === title
        : s.updatedAt.toDateString() === yesterday.toDateString(),
    )
    if (matches.length !== 1 || !matches[0]) return false
    this.store.updateSettings({ boundSessionId: matches[0].id })
    return true
  }

  async sessionCommand(arg: string) {
    const { boundSessionId } = this.store.readState()
    const items = await this.conversations()
    if (!items.length) return "没有可继续的会话，直接发消息即可开始。"
    if (!arg)
      return [
        "发送 /session 名称或编号继续，/new 开新会话",
        ...items.map(
          (s) =>
            `${s.id === boundSessionId ? "当前 · " : ""}${s.name}  ${key(s.id)} · ${s.updatedAt.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}`,
        ),
      ].join("\n")
    const item = choose(items, arg)
    if (!item) return "未找到唯一会话。请发送 /session 查看会话编号。"
    this.store.updateSettings({ boundSessionId: item.id })
    return `已回到「${item.name}」。`
  }

  private allowed(
    id: string,
    engineId: string,
    projectId: string | undefined,
    policy: WeixinPolicy | undefined,
  ) {
    const own = this.store.sessionTarget(id, projectId)
    if (own && own.engineId !== engineId) return false
    if (
      !own &&
      (!projectId ||
        !policy?.allowDesktopSessions ||
        this.store.readBoundSessionCapabilityMode(id))
    )
      return false
    return (
      !policy ||
      candidates(policy, projectId).some(
        (t) =>
          t.engineId === engineId &&
          (!own ||
            (t.model === own.model &&
              t.reasoningEffort === own.reasoningEffort)),
      )
    )
  }

  async current(id: string) {
    const project = await this.project()
    const { policy } = this.store.workspace()
    const session = await this.eligibleSession(id, policy, project)
    if (!session) throw new ConfigurationError("WeChat session unavailable.")
    return session
  }

  private async eligibleSession(
    id: string,
    policy: WeixinPolicy | undefined,
    project: Project | undefined,
  ) {
    const external = this.options.engines.sessionSummary(id)
    const metadata = external
      ? undefined
      : await this.options.threadStore.readThreadMetadata(id)
    const sidebar = await this.options.handlers.readSidebar()
    const entry = sidebar.ok ? sidebar.value.entries[id] : undefined
    const cwd = external?.cwd ?? metadata?.workingDirectory
    const engineId = external?.engineId ?? "yakitori"
    // The first policy save may precede the first message after an upgrade.
    // Only the pairing's current dedicated session belongs to it, never the
    // entire historical fence table.
    if (
      metadata &&
      !this.store.workspace().policy &&
      this.store.readState().boundSessionId === id &&
      this.store.readBoundSessionCapabilityMode(id) === "super_agent"
    )
      this.store.rememberSession(id, undefined, native)
    if (
      !sidebar.ok ||
      entry?.archived ||
      external?.archivePending ||
      (!external && !metadata) ||
      (external ?? metadata)?.placement === "side" ||
      !this.allowed(id, engineId, project?.id, policy) ||
      (project &&
        (!(await contains(project, cwd)) ||
          ((external?.projectId ?? metadata?.projectId) &&
            (external?.projectId ?? metadata?.projectId) !== project.id)))
    ) {
      return undefined
    }
    return {
      external,
      cwd,
      title: entry?.title ?? external?.title ?? metadata?.title ?? "未命名会话",
    }
  }

  async nativeSelection(target: WeixinTarget) {
    if (!target.model) return this.options.readDefaultModel()
    const router = this.options.modelRouter
    await router.refresh()
    const choice = router
      .nativeModels()
      .find((model) => model.id === target.model)
    if (!choice) throw new ConfigurationError("Selected model unavailable.")
    return {
      ...choice.selection,
      ...(target.reasoningEffort && { effort: target.reasoningEffort }),
    }
  }

  async *routes(
    record: WeixinInboxRecord,
    project?: Project,
  ): AsyncGenerator<WeixinTarget> {
    const { policy } = this.store.workspace()
    if (!policy) {
      yield native
      return
    }
    const targets = candidates(policy, project?.id)
    const primary = targets[0]
    const simple =
      !record.mediaItems?.length &&
      /^(?:(?:帮我|请)?(?:翻译|润色|改写|纠错|校对|总结)(?:成(?:中文|英文)|下面这段话)?|translate|rewrite|summarize|proofread)\s*[:：]\s*\S/i.test(
        record.bodyText,
      )
    // Avoid opening an ACP session for a self-contained text transformation
    // when native execution is authorized. Otherwise try the main agent first.
    function priority(target: WeixinTarget) {
      if (target === primary) return 0
      if (target.engineId !== "yakitori") return 2
      return simple && primary?.engineId !== "yakitori" ? -1 : 1
    }
    targets.sort((a, b) => {
      const order = priority(a) - priority(b)
      if (order) return order
      const left = targetKey(a)
      const right = targetKey(b)
      return left < right ? -1 : left > right ? 1 : 0
    })
    const image = record.mediaItems?.some(
      (item) => item.type === WeixinMessageItemType.IMAGE,
    )
    const seen = new Set<string>()
    for (const target of targets) {
      const identity = targetKey(target)
      if (seen.has(identity)) continue
      seen.add(identity)
      if (target.engineId === "yakitori") {
        if (!target.model) await this.options.modelRouter.refresh()
        const choice = await this.nativeSelection(target).catch(() => undefined)
        if (!choice) continue
        const preview = this.options.modelRouter.preview(
          choice,
          image ? { inputModalities: ["image"] } : {},
        )
        if (preview.available && (simple || preview.toolPolicy !== "chat_only"))
          yield target
      } else {
        const engine = this.options.engines
          .engines()
          .find((e) => e.id === target.engineId)
        if (!engine?.available || engine.requiresSignIn) continue
        const catalog = engine.catalog
        if (catalog?.status === "ready") {
          if (image && !catalog.capabilities.prompt?.image) continue
          const model = catalog.controls.find(isAcpModelControl)
          if (
            target.model &&
            model &&
            !model.options.some((o) => o.value === target.model)
          )
            continue
          const effort =
            target.model && Object.hasOwn(catalog.modelOptions, target.model)
              ? catalog.modelOptions[target.model]?.find(isAcpEffortControl)
              : undefined
          if (
            target.reasoningEffort &&
            effort &&
            !effort.options.some((o) => o.value === target.reasoningEffort)
          )
            continue
        }
        yield target
      }
    }
  }
}
