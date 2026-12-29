import { expect, it } from "vitest"
import { translators } from "../../src/gui/i18n/messages.ts"
import {
  buildActivitySections,
  collectActivitySessions,
  defaultActivityOptions,
  hasActiveSessions,
} from "../../src/gui/lib/sidebar-activity.ts"
import { sessionReadKey } from "../../src/gui/store/session-read-store.ts"
import type { ApiSessionSummary } from "../../src/protocol/application.ts"
import type { WorkbenchExternalSession } from "../../src/protocol/workbench.ts"

const timestamp = "2026-12-11T08:00:00Z"
const view = {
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

it("ranks Active and Needs attention by status, then last user send and ID", () => {
  const alpha = native("alpha", {
    active: true,
    sidebarAt: "2026-12-11T16:00:00+08:00",
  })
  const zulu = native("zulu", { active: true })
  const foreground = acp("foreground", {
    activity: { status: "running", pendingApprovalCount: 0 },
    sidebarAt: "2026-12-11T09:00:00Z",
    updatedAt: "2026-12-11T09:00:00Z",
  })
  const background = acp("background", {
    activity: { status: "background", pendingApprovalCount: 0 },
  })
  const initial = buildActivitySections({
    ...view,
    sessions: [alpha, background, zulu, foreground],
  })
  expect(initial.active.map((session) => session.id)).toEqual([
    "foreground",
    "zulu",
    "alpha",
    "background",
  ])
  expect(initial.attention).toEqual([])

  const updated = buildActivitySections({
    ...view,
    sessions: [
      {
        ...foreground,
        activity: { status: "background", pendingApprovalCount: 0 },
      },
      zulu,
      {
        ...background,
        activity: { status: "idle", pendingApprovalCount: 0 },
        latestCompletionSeq: 5,
        updatedAt: "2026-12-11T11:00:00Z",
      },
      native("new-unread", {
        latestCompletionSeq: 6,
        sidebarAt: "2026-12-11T09:00:00Z",
        updatedAt: "2026-12-11T09:01:00Z",
      }),
      {
        ...alpha,
        sidebarAt: "2026-12-11T10:00:00Z",
        updatedAt: "2026-12-11T10:00:00Z",
      },
      native("new-failure", { status: "failed", seq: 4 }),
      native("new-wait", { status: "waiting" }),
    ],
  })
  expect(updated.active.map((session) => session.id)).toEqual([
    "new-wait",
    "alpha",
    "zulu",
    "foreground",
  ])
  expect(updated.attention.map((session) => session.id)).toEqual([
    "new-failure",
    "new-unread",
    "background",
  ])
})

it("keeps running parents in Active while routing idle parents with unseen side-chat failures or replies to Needs attention", () => {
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
      sideChats: [{ ...side("completed"), latestCompletionSeq: 3 }],
    }),
    native("side-failure", {
      sideChats: [
        { ...side("failed"), lastTurnStatus: "failed", latestFailureSeq: 6 },
      ],
    }),
    acp("approval", {
      activity: { status: "waiting_approval", pendingApprovalCount: 1 },
      sideChats: [{ ...side("failed-acp"), lastTurnStatus: "failed" }],
    }),
  ]
  const initial = buildActivitySections({ ...view, sessions })
  expect(initial.active.map((session) => session.id)).toEqual([
    "approval",
    "working",
    "background",
  ])
  expect(initial.attention.map((session) => session.id)).toEqual([
    "side-failure",
    "side-unread",
  ])

  const read = buildActivitySections({
    ...view,
    sessions,
    readSeqs: {
      [sessionReadKey("completed", "rollout_completed")]: 3,
      [sessionReadKey("failed", "rollout_failed")]: 6,
    },
  })
  expect(read.active.map((session) => session.id)).toEqual([
    "approval",
    "working",
    "background",
  ])
  expect(read.attention).toEqual([])
  expect(
    read.groups.flatMap((group) => group.sessions.map((session) => session.id)),
  ).toEqual(["side-unread", "side-failure"])
})

it("clears failed and unread chats back to Pinned or date buckets as soon as they are viewed", () => {
  const failed = native("failed", { status: "failed", seq: 7 })
  const pinnedUnread = native("pinned-unread", {
    sectionId: "pinned",
    latestCompletionSeq: 5,
  })
  const pinnedActive = native("pinned-active", {
    sectionId: "pinned",
    active: true,
  })
  const pinnedIdle = native("pinned-idle", { sectionId: "pinned" })
  const sessions = [failed, pinnedUnread, pinnedActive, pinnedIdle]

  const before = buildActivitySections({ ...view, sessions })
  expect(before.active.map((s) => s.id)).toEqual(["pinned-active"])
  expect(before.attention.map((s) => s.id)).toEqual(["failed", "pinned-unread"])
  expect(before.pinned.map((s) => s.id)).toEqual(["pinned-idle"])
  expect(before.unreadAllEntries).toEqual([
    { sessionId: "failed", rolloutId: "rollout_failed", completionSeq: 7 },
    {
      sessionId: "pinned-unread",
      rolloutId: "rollout_pinned-unread",
      completionSeq: 5,
    },
  ])

  const after = buildActivitySections({
    ...view,
    sessions,
    readSeqs: {
      [sessionReadKey(failed.id, failed.rolloutId)]: 7,
      [sessionReadKey(pinnedUnread.id, pinnedUnread.rolloutId)]: 5,
    },
  })
  expect(after.active.map((s) => s.id)).toEqual(["pinned-active"])
  expect(after.attention).toEqual([])
  expect(after.pinned.map((s) => s.id)).toEqual([
    "pinned-unread",
    "pinned-idle",
  ])
  expect(
    after.groups.flatMap((group) => group.sessions.map((s) => s.id)),
  ).toEqual(["failed"])
})

it("shows the active indicator only for live active sessions and ignores unread, failed, archived, and side rows", () => {
  const idle = native("global")
  const unread = native("unread", { latestCompletionSeq: 5 })
  const failed = native("failed", { status: "failed", seq: 4 })
  const lists = {
    project: {
      sessions: [
        { ...idle, active: true },
        native("side", { placement: "side", active: true }),
      ],
    },
    "sidebar:archived": {
      sessions: [native("archived", { active: true })],
    },
    "": { sessions: [idle, unread, failed] },
  }
  expect(hasActiveSessions(lists, new Set())).toBe(false)
  expect(
    hasActiveSessions(
      {
        ...lists,
        "": { sessions: [{ ...idle, active: true }, unread, failed] },
      },
      new Set(),
    ),
  ).toBe(true)
  const result = buildActivitySections({
    ...view,
    sessions: collectActivitySessions(lists, new Set(), {}),
  })
  expect(result.active).toEqual([])
  expect(result.attention.map((session) => session.id)).toEqual([
    "failed",
    "unread",
  ])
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
  )
  expect(pending.map((session) => session.id)).toEqual(["cached"])
  const hydrated = collectActivitySessions(
    {
      "": { sessions: [native("recent")], nextCursor: "older" },
      project: { sessions: [cached] },
    },
    new Set(),
    {},
  )
  expect(hydrated.map((session) => session.id)).toEqual(["recent"])
})
