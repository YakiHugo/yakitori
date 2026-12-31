import type { AutomationCommand } from "../../protocol/automation.ts"
import { calendarFields } from "../../shared/automation-time.ts"
import { plainToolName } from "../../runtime/tools/tool-name.ts"
import type { RuntimeTool } from "../../runtime/tools/types.ts"
import {
  fields,
  nextOccurrence,
  parseDraft,
  text,
} from "../automation-schedule.ts"
import type { Automations } from "../automations.ts"
import { ConfigurationError } from "../config-errors.ts"

const labels = {
  create: "创建",
  update: "修改",
  pause: "暂停",
  resume: "恢复",
  delete: "删除",
  run: "运行",
}

export const confirmationPattern =
  /^(确认(?:创建|修改|暂停|恢复|删除)|取消) [a-f0-9]{8}$/

function describeCalendar(expression: string) {
  const fields = calendarFields(expression)
  if (!fields) return `Cron ${expression}`
  const { frequency, time, day } = fields
  if (frequency === "Weekly")
    return `每周${"日一二三四五六"[Number(day)]} ${time}`
  if (frequency === "Monthly") return `每月 ${day} 日 ${time}`
  return `${frequency === "Weekdays" ? "工作日" : "每日"} ${time}`
}

export function proposalMessage(
  plans: Automations,
  owner: string,
  turnId: string,
) {
  const proposal = plans.proposal(owner)
  if (!proposal || proposal.turnId !== turnId) return
  const { code, command } = proposal
  const plan =
    "draft" in command
      ? command.draft
      : plans.owned(owner).find((p) => p.id === command.id)
  if (!plan) return
  const t = plan.trigger
  const label = labels[command.action]
  const lines = [
    `待确认${label}「${plan.name}」`,
    `任务内容 ${JSON.stringify(plan.prompt)}`,
    t.kind === "cron"
      ? `${describeCalendar(t.expression)} · ${t.timezone}`
      : t.kind === "once"
        ? "仅一次"
        : t.kind === "interval"
          ? `每 ${t.minutes} 分钟`
          : "事件",
    `${plan.target === "new" ? "每次新建会话" : "专属会话"} · ${plan.access === "web" ? "联网搜索" : "无工具"} · 结果发送至当前微信`,
  ]
  if (
    command.action === "create" ||
    command.action === "update" ||
    command.action === "resume"
  ) {
    try {
      const next = nextOccurrence(t, Date.now())
      if (next)
        lines.push(
          `下次计划 ${new Date(next).toLocaleString("zh-CN", { timeZone: t.kind === "cron" ? t.timezone : "Asia/Shanghai", timeZoneName: "short" })}`,
        )
    } catch {
      return "计划时间已过，请重新设置。"
    }
  }
  lines.push(`回复「确认${label} ${code}」或「取消 ${code}」。`)
  return lines.join("\n")
}

export function automationTool(
  authorize: () => { plans: Automations; owner: string } | undefined,
): RuntimeTool {
  return {
    toolName: plainToolName("manage_automation"),
    effect: "mutate",
    approvalRequirement: { kind: "none" },
    description:
      "Manage this WeChat owner's schedules. list/get read plans. All changes only stage a proposal, replacing the previous draft. The host shows the exact terms and obtains confirmation separately. Never claim a draft is active. To revise a pending creation propose_create again. Send all fields for updates. Use five-field cron with an IANA time zone, interval minutes, or once at Unix milliseconds.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "get",
            "propose_create",
            "propose_update",
            "pause",
            "resume",
            "delete",
          ],
        },
        id: { type: "string" },
        name: { type: "string" },
        prompt: { type: "string" },
        target: { type: "string", enum: ["new", "dedicated"] },
        access: { type: "string", enum: ["none", "web"] },
        trigger: {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          properties: {
            kind: { type: "string", enum: ["cron", "once", "interval"] },
            expression: { type: "string" },
            timezone: { type: "string" },
            at: { type: "integer" },
            minutes: { type: "integer" },
          },
        },
      },
    },
    async execute(input, context) {
      try {
        const auth = authorize()
        if (!auth)
          throw new ConfigurationError(
            "This WeChat session is no longer authorized.",
          )
        const { plans, owner } = auth
        const c = fields(input)
        const all = plans.owned(owner)
        const current = all.find((p) => p.id === c.id)
        if (c.action !== "list" && c.action !== "propose_create" && !current)
          throw new ConfigurationError("Unknown plan.")
        if (c.action === "list" || c.action === "get") {
          const content = JSON.stringify(
            c.action === "list"
              ? all
              : {
                  plan: current,
                  runs: plans
                    .read()
                    .runs.filter((r) => r.automationId === current?.id)
                    .map((r) => ({
                      at: r.at,
                      status: r.status,
                      delivery: r.delivery,
                    })),
                },
          )
          return { ok: true, output: content, content }
        }
        let command: AutomationCommand
        if (c.action === "propose_create" || c.action === "propose_update") {
          const draft = parseDraft({
            name: c.name,
            prompt: c.prompt,
            target: c.target ?? "dedicated",
            access: c.access ?? "none",
            trigger: c.trigger,
            catchUp: false,
            notify: "failure",
          })
          command =
            c.action === "propose_create"
              ? { action: "create", draft }
              : {
                  action: "update",
                  draft,
                  id: text(c.id),
                  revision: current?.revision ?? 0,
                }
        } else if (
          current &&
          (c.action === "pause" ||
            c.action === "resume" ||
            c.action === "delete")
        ) {
          command = {
            action: c.action,
            id: current.id,
            revision: current.revision,
          }
        } else throw new ConfigurationError("Unknown operation.")
        plans.propose(owner, command, text(context.turnId))
        return {
          ok: true,
          output: { status: "pending_confirmation" },
          content: "Draft only. The host will send the plan for confirmation.",
        }
      } catch (error) {
        if (!(error instanceof ConfigurationError)) throw error
        return {
          ok: false,
          code: "invalid_plan",
          message: error.message,
          content: error.message,
        }
      }
    },
  }
}

export function confirmationReply(
  plans: Automations,
  owner: string,
  reply: string,
) {
  const pending = plans.proposal(owner)
  if (!pending) return "没有待确认的计划。"
  const { code, command } = pending
  const label = labels[command.action]
  const accept = reply === `确认${label} ${code}`
  if (!accept && reply !== `取消 ${code}`)
    return "确认编号或操作不匹配，请检查最新计划。"
  try {
    if (!plans.confirm(owner, code, accept)) return "计划已失效。"
    return accept ? `已${label}自动化计划。` : "已取消草案。"
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error
    return "计划已变更或时间已过，请重新提交。"
  }
}
