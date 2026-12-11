import { expect, it } from "vitest"
import { translators } from "../../src/gui/i18n/messages.ts"
import {
  type ActivityPriority,
  buildActivitySections,
  collectActivitySessions,
  defaultActivityOptions,
  hasAttentionSessions,
} from "../../src/gui/lib/sidebar-activity.ts"
import { sessionReadKey } from "../../src/gui/store/session-read-store.ts"
import type { ApiSessionSummary } from "../../src/protocol/application.ts"
import type { WorkbenchExternalSession } from "../../src/protocol/workbench.ts"

const timestamp = "2026-12-11T08:00:00Z"
const apiBase = "http://localhost"
const emptyPriority: ActivityPriority = new Map()
const view = {
  apiBase,
  previousPriority: emptyPriority,
  readSeqs: {},
  options: defaultActivityOptions,
  locale: "en",
  t: translators.en,
} as const

function native(
  id: string,
  fields: Partial<ApiSessionSummary> = {},
): ApiSessionSummary {
  return {
    id,
    rolloutId: `rollout_${id}`,
    conversationId: id,
    seq: 1,
    updatedAt: timestamp,
    createdAt: timestamp,
    ...fields,
  }
}

function acp(
  id: string,
  fields: Partial<WorkbenchExternalSession> = {},
): WorkbenchExternalSession {
  return {
    id,
    engineId: "native",
    workingDirectory: "/project",
    updatedAt: timestamp,
    createdAt: timestamp,
    ...fields,
  }
}

it("reorders incoming and existing Priority rows by live urgency, update time, then ID", () => {
  const alpha = native("alpha", {
    active: true,
    updatedAt: "2026-12-11T16:00:00+08:00",
  })
  const zulu = native("zulu", { active: true, updatedAt: timestamp })
  const foreground = acp("foreground", {
    activity: { status: "running", pendingApprovalCount: 0 },
    updatedAt: "2026-12-11T09:00:00Z",
  })
  const background = acp("background", {
    activity: { status: "background", pendingApprovalCount: 0 },
  })
  const initial = buildActivitySections({
    ...view,
    sessions: [alpha, background, zulu, foreground],
  })
  expect(initial.priority.map((session) => session.id)).toEqual([
    "foreground",
    "zulu",
    "alpha",
    "background",
  ])

  const updated = buildActivitySections({
    ...view,
    sessions: [
      {
        ...foreground,
        activity: { status: "background", pendingApprovalCount: 0 },
      },
      zulu,
      { ...background, latestCompletionSeq: 5 },
      { ...alpha, updatedAt: "2026-12-11T10:00:00Z" },
      native("new-failure", { status: "failed" }),
      native("new-wait", { status: "waiting" }),
    ],
    previousPriority: initial.priorityState,
  })
  expect(updated.priority.map((session) => session.id)).toEqual([
    "new-wait",
    "new-failure",
    "background",
    "alpha",
    "zulu",
    "foreground",
  ])
})

it("uses the most urgent parent or side-chat signal when a conversation is also running", () => {
  const side = (id: string) => ({
    id,
    rolloutId: `rollout_${id}`,
    running: false,
    updatedAt: timestamp,
  })
  const sessions = [
    acp("background", {
      activity: { status: "background", pendingApprovalCount: 0 },
    }),
    native("working", { sideChats: [{ ...side("running"), running: true }] }),
    native("side-unread", {
      active: true,
      sideChats: [{ ...side("completed"), latestCompletionSeq: 3 }],
    }),
    native("side-failure", {
      latestCompletionSeq: 2,
      active: true,
      sideChats: [{ ...side("failed"), lastTurnStatus: "failed" }],
    }),
    acp("approval", {
      activity: { status: "waiting_approval", pendingApprovalCount: 1 },
      sideChats: [{ ...side("failed-acp"), lastTurnStatus: "failed" }],
    }),
  ]
  const initial = buildActivitySections({ ...view, sessions })
  expect(initial.priority.map((session) => session.id)).toEqual([
    "approval",
    "side-failure",
    "side-unread",
    "working",
    "background",
  ])

  const read = buildActivitySections({
    ...view,
    sessions,
    previousPriority: initial.priorityState,
    readSeqs: {
      [sessionReadKey(apiBase, "completed", "rollout_completed")]: 3,
    },
  })
  expect(read.priority.map((session) => session.id)).toEqual([
    "approval",
    "side-failure",
    "working",
    "side-unread",
    "background",
  ])
  expect(read.readPriorityIds.size).toBe(0)
})

it("keeps a read project-only chat at its last urgency while its row is still cached", () => {
  const unread = native("old-unread", {
    projectId: "project",
    latestCompletionSeq: 5,
  })
  const recent = native("recent", {
    active: true,
    updatedAt: "2026-12-12T08:00:00Z",
  })
  const lists = {
    "": { sessions: [recent], nextCursor: "older" },
    project: { sessions: [unread, native("old-idle")] },
  }
  const sections = (
    previousPriority: ActivityPriority,
    readSeqs: Readonly<Record<string, number>> = {},
    deletingIds = new Set<string>(),
  ) =>
    buildActivitySections({
      ...view,
      sessions: collectActivitySessions(
        lists,
        deletingIds,
        readSeqs,
        apiBase,
        previousPriority,
      ),
      previousPriority,
      readSeqs,
    })
  const initial = sections(emptyPriority)
  expect(initial.priority.map((session) => session.id)).toEqual([
    "old-unread",
    "recent",
  ])

  const readSeqs = { [sessionReadKey(apiBase, unread.id, unread.rolloutId)]: 5 }
  const read = sections(initial.priorityState, readSeqs)
  expect(read.priority.map((session) => session.id)).toEqual([
    "old-unread",
    "recent",
  ])
  expect(read.readPriorityIds).toEqual(new Set(["old-unread"]))
  expect(read.groups).toEqual([])

  const removed = sections(read.priorityState, readSeqs, new Set([unread.id]))
  expect(removed.priority.map((session) => session.id)).toEqual(["recent"])
  expect(removed.priorityState.has(unread.id)).toBe(false)
})

it("clears only idle Priority rows rendered under the current project, engine and Pinned settings", () => {
  const sessions = [
    native("visible", { projectId: "p" }),
    native("other-project", { projectId: "q" }),
    native("pin", { projectId: "p", sectionId: "pinned" }),
    acp("external", { projectId: "p" }),
  ]
  const admitted = buildActivitySections({
    ...view,
    sessions: sessions.map((session) => ({ ...session, active: true })),
  })
  const filtered = buildActivitySections({
    ...view,
    sessions,
    previousPriority: admitted.priorityState,
    options: {
      ...view.options,
      projectId: "p",
      engineId: "yakitori",
      showPinned: true,
    },
  })
  expect(filtered.readPriorityIds).toEqual(new Set(["visible"]))
  expect(filtered.pinned.map((session) => session.id)).toEqual(["pin"])
  const remaining = new Map(filtered.priorityState)
  for (const id of filtered.readPriorityIds) remaining.delete(id)

  const all = buildActivitySections({
    ...view,
    sessions,
    previousPriority: remaining,
  })
  expect(all.readPriorityIds).toEqual(
    new Set(["external", "other-project", "pin"]),
  )
  const external = buildActivitySections({
    ...view,
    sessions,
    previousPriority: remaining,
    options: { ...view.options, engineId: "native" },
  })
  expect(external.priority.map((session) => session.id)).toEqual(["external"])
  expect(external.groups).toEqual([])
})

it("uses the same live rows for the attention indicator and the Priority section", () => {
  const idle = native("global")
  const lists = {
    project: {
      sessions: [
        { ...idle, active: true },
        native("side", { placement: "side", active: true }),
      ],
    },
    "sidebar:archived": {
      sessions: [native("archived", { latestCompletionSeq: 3 })],
    },
    "": { sessions: [idle] },
  }
  expect(hasAttentionSessions(lists, new Set(), {}, apiBase)).toBe(false)
  const result = buildActivitySections({
    ...view,
    sessions: collectActivitySessions(
      lists,
      new Set(),
      {},
      apiBase,
      emptyPriority,
    ),
  })
  expect(result.priority).toEqual([])
  expect(
    result.groups.flatMap((group) =>
      group.sessions.map((session) => session.id),
    ),
  ).toEqual(["global"])
})

it("keeps cached project rows on the timeline until the first global page is available", () => {
  const cached = native("cached", { projectId: "project" })
  const pending = collectActivitySessions(
    {
      "": { sessions: [], initialPagePending: true },
      project: { sessions: [cached] },
    },
    new Set(),
    {},
    apiBase,
    emptyPriority,
  )
  expect(pending.map((session) => session.id)).toEqual(["cached"])
  const hydrated = collectActivitySessions(
    {
      "": { sessions: [native("recent")], nextCursor: "older" },
      project: { sessions: [cached] },
    },
    new Set(),
    {},
    apiBase,
    emptyPriority,
  )
  expect(hydrated.map((session) => session.id)).toEqual(["recent"])
})
