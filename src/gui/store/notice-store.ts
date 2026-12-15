import { create } from "zustand"

export type NoticeTone = "neutral" | "warning" | "error"

export type TransientCornerNotice = Readonly<{
  id: string
  key: string
  tone: NoticeTone
  message: string
  autoDismissMs: number
}>

type NoticeStoreState = Readonly<{
  notices: readonly TransientCornerNotice[]
  dismissedGlobalFingerprints: ReadonlySet<string>
}>

type NoticeStore = NoticeStoreState & {
  push(input: {
    message: string
    tone?: NoticeTone
    key?: string
    autoDismissMs?: number
  }): string
  dismiss(id: string): void
  pause(id: string): void
  resume(id: string): void
  dismissGlobal(fingerprint: string): void
  clearGlobalDismissals(prefix?: string): void
  reset(): void
}

const DEFAULT_AUTO_DISMISS_MS = 4500
const RESUME_AUTO_DISMISS_MS = 2000
const MAX_TRANSIENT_NOTICES = 3

let sequence = 0
const timers = new Map<string, ReturnType<typeof setTimeout>>()

function clearTimer(id: string) {
  const timer = timers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    timers.delete(id)
  }
}

export const useNoticeStore = create<NoticeStore>()((set, get) => {
  const schedule = (id: string, delayMs: number) => {
    clearTimer(id)
    if (delayMs <= 0) return
    timers.set(
      id,
      setTimeout(() => {
        timers.delete(id)
        get().dismiss(id)
      }, delayMs),
    )
  }

  return {
    notices: [],
    dismissedGlobalFingerprints: new Set(),
    push({
      message,
      tone = "error",
      key,
      autoDismissMs = DEFAULT_AUTO_DISMISS_MS,
    }) {
      const normalized = message.trim()
      if (!normalized) return ""
      const dedupeKey = key ?? `${tone}:${normalized}`
      const existing = get().notices.find((entry) => entry.key === dedupeKey)
      if (existing) {
        const updated: TransientCornerNotice = {
          ...existing,
          tone,
          message: normalized,
          autoDismissMs,
        }
        set((state) => ({
          notices: state.notices.map((entry) =>
            entry.id === existing.id ? updated : entry,
          ),
        }))
        schedule(existing.id, autoDismissMs)
        return existing.id
      }
      const id = `notice_${++sequence}`
      const entry: TransientCornerNotice = {
        id,
        key: dedupeKey,
        tone,
        message: normalized,
        autoDismissMs,
      }
      set((state) => {
        const next = [...state.notices, entry]
        while (next.length > MAX_TRANSIENT_NOTICES) {
          const evicted = next.shift()
          if (evicted) clearTimer(evicted.id)
        }
        return { notices: next }
      })
      schedule(id, autoDismissMs)
      return id
    },
    dismiss(id) {
      clearTimer(id)
      set((state) => {
        const notices = state.notices.filter((entry) => entry.id !== id)
        return notices.length === state.notices.length ? state : { notices }
      })
    },
    pause(id) {
      clearTimer(id)
    },
    resume(id) {
      const entry = get().notices.find((item) => item.id === id)
      if (!entry || entry.autoDismissMs <= 0) return
      schedule(id, Math.min(entry.autoDismissMs, RESUME_AUTO_DISMISS_MS))
    },
    dismissGlobal(fingerprint) {
      set((state) => {
        if (state.dismissedGlobalFingerprints.has(fingerprint)) return state
        const next = new Set(state.dismissedGlobalFingerprints)
        next.add(fingerprint)
        return { dismissedGlobalFingerprints: next }
      })
    },
    clearGlobalDismissals(prefix) {
      set((state) => {
        if (state.dismissedGlobalFingerprints.size === 0) return state
        if (prefix === undefined)
          return { dismissedGlobalFingerprints: new Set() }
        const next = new Set(
          [...state.dismissedGlobalFingerprints].filter(
            (item) => !item.startsWith(prefix),
          ),
        )
        return next.size === state.dismissedGlobalFingerprints.size
          ? state
          : { dismissedGlobalFingerprints: next }
      })
    },
    reset() {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      set({ notices: [], dismissedGlobalFingerprints: new Set() })
    },
  }
})
