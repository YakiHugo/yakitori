import { useLayoutEffect, useRef, useState } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import {
  NativeComposer,
  NativeConversationPane,
} from "../../../src/gui/components/native-conversation-pane.tsx"
import { TooltipProvider } from "../../../src/gui/components/ui/tooltip.tsx"
import {
  createExecutionViewState,
  type ExecutionEntry,
  projectExecutionView,
  type TurnTiming,
} from "../../../src/shared/execution-view.ts"
import { useTranslation } from "../../../src/gui/i18n/use-translation.ts"
import { textInputDraft } from "../../../src/gui/input-draft.ts"
import { getAppRpcClient } from "../../../src/gui/lib/rpc-client.ts"
import { usePreferencesStore } from "../../../src/gui/store/preferences-store.ts"
import {
  emptyVisualizationState,
  type VisualizationState,
} from "../../../src/protocol/visualization.ts"
import "../../../src/gui/styles/globals.css"

const chart = "近七日任务完成情况（模拟数据）"
const comparison = "会话呈现对比"
const stackedTitle = "转录耗时与补跑范围（模拟数据）"
const apiBase = "http://127.0.0.1"
const documents = new Map<string, string>()
const saved = new Map<string, VisualizationState>()
// The browser spec covers the real server and journal. Here only answer
// data and the corresponding document reads come from the fixture.
Object.assign(getAppRpcClient(apiBase), {
  async request(
    method: string,
    {
      sessionId,
      id,
      revision,
      content,
    }: { sessionId: string; id: string } & VisualizationState,
  ) {
    if (method === "session/elicitation/list") return { requests: [] }
    const html = documents.get(sessionId + id)
    const state = saved.get(sessionId + id) ?? emptyVisualizationState
    if (method === "session/visualization/update" && html) {
      if (state.revision !== revision) return { updated: false, state }
      const next = { revision: revision + 1, content }
      saved.set(sessionId + id, next)
      const pane = document.getElementById(sessionId)
      if (pane) pane.dataset.savedRevision = String(next.revision)
      return { updated: true, state: next }
    }
    if (method !== "session/visualization/read" || !html)
      throw new Error(`Unexpected fixture request: ${method}`)
    return { html, state }
  },
})

function transcript(side: boolean, source?: { id: string; title: string }) {
  const turns = [
    [
      "先帮我理一下这周的任务。",
      "可以先把七天的记录按完成时间排好。每条记录保留任务名、所属方案、完成日期和最后状态。\n\n遇到同名任务时，先核对任务编号，避免重复统计。",
    ],
    [
      "跨天的任务算在哪天？",
      "按最终完成的那一天计数。比如周二开始、周四验收通过，就记在周四。\n\n如果验收后又重新打开，等下一次通过再计入。",
    ],
    [
      "周末的记录也保留吗？",
      "保留。连续七天都放在横轴上，周末的变化也能看清。\n\n若当天确实没有任务完成就记为零。缺少记录的日期需要单独标注，免得被误读成零。",
    ],
    [
      "两个方案的数据可以直接比较吗？",
      "先统一任务拆分的粒度。一份报告如果在方案 A 下算一项，在方案 B 下也要算一项。\n\n核对完这些定义，再按同一时区和同一截点汇总。",
    ],
    [
      "准备两种图形让我试试。",
      "折线图适合追踪一周里的变化，柱状图方便逐日比较。切换图形时，图里的数据和日期顺序都保持一致。",
    ],
    source?.title === stackedTitle
      ? [
          "转录中断后再试，需要多花多少时间？",
          `切换指标查看耗时或补跑范围，悬停在条形图上可以查看每一项。\n\n${chart}\n\n这里使用模拟数据，实际耗时取决于录音长度和中断位置。`,
        ]
      : source?.title === comparison
        ? [
            "不同会话在生成中和结束后各是什么样？",
            `选一种会话，再切换查看时机，就能比较同一条答复在三个阶段的显示效果。\n\n${chart}\n\n展开活动可以查看中间步骤。这里展示的内容都是模拟数据。`,
          ]
        : side
          ? [
              "这两种方案每天相差多少？",
              `切换到柱状图，展开详情可核对每日数据。\n\n${chart}\n\n逐日比较时，用同一天的两项完成数相减，就能看出差距。`,
            ]
          : [
              "对比一下方案 A 和方案 B 近七天的完成情况。",
              `这组模拟数据可以切换折线图和柱状图，也可以展开查看每日详情。\n\n${chart}\n\n建议先看两条线的整体走势，再选差距最大的几天核对任务明细。`,
            ],
    [
      "完成数较高就表示效率更好吗？",
      "还需要考虑任务难度和参与人数。把相近类型的任务分到一组，再对比投入工时，会更有参考价值。",
    ],
    [
      "那怎么判断变化是不是偶然的？",
      "可以补充前几周相同星期的数据，查看同一天的典型范围。\n\n再把发布日、节假日和集中验收的时间标出来，判断峰值有没有共同原因。",
    ],
    [
      "如果周五集中验收呢？",
      "把开发完成和验收通过分别记录。两条记录之间的时间能说明任务在等待验收时积压了多久。\n\n周五的峰值可能来自整周累积的待验收任务。",
    ],
    [
      "哪些信息适合放进周报？",
      "开头放七天的完成趋势和一句结论。接下来列出需要解释的变化，并附上对应日期的任务样例。\n\n最后写下周准备验证的假设，让读者知道还缺哪些信息。",
    ],
    [
      "下周复盘时还要准备什么？",
      "保留本周的统计口径和原始任务清单。下周再补上同样的字段，就能逐项核对变化。\n\n建议单独记录中途调整的任务范围，以及每次重新打开的原因。",
    ],
  ] as const
  const entries: ExecutionEntry[] = []
  const turnTimings: Record<string, TurnTiming> = {}
  for (const [index, [question, answer]] of turns.entries()) {
    const turnId = `${side ? "side" : "main"}-${index}`
    const inputId = `${turnId}-input`
    const at = new Date(Date.UTC(2026, 11, 12, 7, index)).toISOString()
    const document = answer.includes(chart) && source
    entries.push(
      {
        kind: "user_input",
        inputId,
        text: question,
        content: textInputDraft(question),
        at,
      },
      {
        kind: "assistant",
        itemId: `${turnId}-answer`,
        turnId,
        text: document
          ? answer.replace(
              chart,
              `[${document.title}](yakitori-viz:${document.id})`,
            )
          : answer,
        status: "completed",
        at,
      },
    )
    turnTimings[turnId] = {
      inputId,
      completedAt: at,
      ...(document && {
        outcome: {
          status: "completed",
          answerItemIds: [`${turnId}-answer`],
          visualizations: [
            { ...document, version: 1, itemId: `${turnId}-tool` },
          ],
        },
      }),
    }
  }
  return {
    ...projectExecutionView(createExecutionViewState()),
    entries,
    turnTimings,
  }
}

function Pane({ id }: { id: "main" | "side" }) {
  const side = id === "side"
  const { t } = useTranslation()
  const root = useRef<HTMLElement>(null)
  const [view, setView] = useState(() => transcript(side))
  const [draft, setDraft] = useState(() => textInputDraft(""))
  useLayoutEffect(() => {
    const pane = root.current
    if (!pane) return
    const show = (event: Event) => {
      const { html, prototype, stacked } = (
        event as CustomEvent<{
          html: string
          prototype: boolean
          stacked: boolean
        }>
      ).detail
      const key = `viz_${crypto.randomUUID()}`
      documents.set(id + key, html)
      flushSync(() =>
        setView(
          transcript(side, {
            id: key,
            title: stacked ? stackedTitle : prototype ? comparison : chart,
          }),
        ),
      )
      const viewport = pane.querySelector<HTMLElement>(
        ".conversation-transcript-viewport",
      )
      const slot = pane.querySelector(".markdown > section > div:last-child")
      if (!viewport || !slot) throw new Error("Missing visualization slot")
      viewport.scrollTop +=
        slot.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top -
        132
    }
    pane.addEventListener("sample", show)
    return () => pane.removeEventListener("sample", show)
  }, [id, side])
  return (
    <section
      ref={root}
      id={id}
      className={
        side ? "side-chat-panel border-l" : "flex min-h-0 min-w-0 flex-col"
      }
    >
      <header className="flex h-12 shrink-0 items-center gap-3 border-b px-5 text-body font-medium">
        {side ? "每日对比" : "消息呈现示例"}
        <span className="ml-auto text-caption font-normal text-muted-foreground">
          {side ? t("Side chat") : "模拟数据"}
        </span>
      </header>
      <NativeConversationPane
        side={side}
        scope={{
          threadId: id,
          sessionId: id,
          rolloutId: `${id}-rollout`,
          workspaceRoot: undefined,
          apiBase,
          capabilities: {
            editable: false,
            supportsContextExcerpts: true,
            historyOwnership: "canonical",
          },
          interactiveQuestions: false,
        }}
        isCurrent={() => true}
        view={view}
        scrollPosition={{ initialPosition: { top: 0, follow: false } }}
      >
        <NativeComposer
          sessionId={id}
          editorKey={id}
          apiBase={apiBase}
          view={view}
          draft={draft}
          setPromptDraft={setDraft}
          isCurrentDraft={(value) => value === draft}
          label={t(side ? "Message side chat" : "Message the Mate")}
          {...(side && { sideChatTarget: t("Send to side chat") })}
          model={undefined}
          preview={undefined}
          excerpts={[]}
          sessionSkills={[]}
          allowAttachments={false}
          attachmentTarget={() => undefined}
          removePromptExcerpt={() => {}}
          updatePromptExcerpt={() => {}}
          submissionBlocked
          onSubmit={() => {}}
          onCancel={() => {}}
        />
      </NativeConversationPane>
    </section>
  )
}

usePreferencesStore.setState({ language: "zh-CN" })
const root = document.getElementById("app")
if (!root) throw new Error("Missing root")
createRoot(root).render(
  <TooltipProvider>
    <main className="grid h-dvh grid-cols-[65%_35%] overflow-hidden">
      <Pane id="main" />
      <Pane id="side" />
    </main>
  </TooltipProvider>,
)
