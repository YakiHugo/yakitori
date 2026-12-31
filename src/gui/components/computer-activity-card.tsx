import {
  ChevronRight,
  CircleAlert,
  Monitor,
  PanelRightOpen,
  PictureInPicture2,
} from "lucide-react"
import { type ReactNode, useEffect, useId, useState } from "react"
import { createPortal } from "react-dom"
import {
  type ComputerAppContext,
  type ComputerCaptureImage,
  isComputerToolEntry,
  latestComputerImage,
} from "../computer-activity.ts"
import type { ComputerBatch } from "../conversation-activity.ts"
import type { ExecutionEntry } from "../../shared/execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { cn } from "../lib/utils.ts"
import { useThreadScopeState } from "../store/thread-scope-store.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { presentComputerBatch } from "../tool-presentation.ts"
import { sweepActivityLabel } from "./activity-motion.ts"
import { useComputerActivityContext } from "./computer-activity-context.ts"
import {
  dockPicture,
  floatPicture,
  supportsComputerPicture,
} from "./computer-picture.tsx"
import { useConversationScope } from "./conversation-scope.tsx"
import { ImageLightbox } from "./image-lightbox.tsx"
import { TranscriptDisclosureContent } from "./transcript-disclosure.tsx"
import { Collapsible, CollapsibleTrigger } from "./ui/collapsible.tsx"
import "./computer-activity-card.css"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>

export function ComputerActivityCard({
  entries: items,
  current = false,
  children,
  computerContext: computerContextOverride,
  apiBase: apiBaseOverride,
  sidePanelOpen: sidePanelOpenOverride,
  onOpenSidePanel,
}: Readonly<{
  entries: ComputerBatch
  current?: boolean
  children: ReactNode
  computerContext?: ComputerAppContext | undefined
  apiBase?: string | undefined
  sidePanelOpen?: boolean | undefined
  onOpenSidePanel?: (() => void) | undefined
}>) {
  const { t } = useTranslation()
  const entries: [ToolEntry, ...ToolEntry[]] = [
    items[0],
    ...items.slice(1).filter(isComputerToolEntry),
  ]
  const scope = useConversationScope()
  const contextFromTree = useComputerActivityContext()
  const computerContext = computerContextOverride ?? contextFromTree
  const apiBase = apiBaseOverride ?? scope.apiBase
  const contentId = useId()
  const [lightboxImage, setLightboxImage] = useState<ComputerCaptureImage>()

  const storeComputerPanelOpen = useWorkspaceStore((state) => {
    const presentation = state.presentationBySession[state.sessionId ?? ""]
    if (!presentation?.open || presentation.activeId === undefined) return false
    const activeTab = state.tabs.find((tab) => tab.id === presentation.activeId)
    return activeTab?.kind === "computer"
  })
  const sidePanelOpen = sidePanelOpenOverride ?? storeComputerPanelOpen

  const [choices, setChoices] = useThreadScopeState<
    ReadonlyMap<string, boolean>
  >(scope.threadId, `computer-cards:${entries[0].turnId}`, () => new Map())
  const anchor = entries.find((entry) => choices.has(entry.execution.itemId))
  const choice = anchor && choices.get(anchor.execution.itemId)
  const focused =
    scope.focusItemId !== undefined &&
    entries.some((entry) => entry.execution.itemId === scope.focusItemId)
  const stepsOpen = choice ?? focused
  const setStepsOpen = (nextOpen: boolean) => {
    setChoices((previous) => {
      const next = new Map(previous)
      for (const entry of entries) next.delete(entry.execution.itemId)
      next.set((anchor ?? entries[0]).execution.itemId, nextOpen)
      return next
    })
  }

  const summary = presentComputerBatch(entries, t, computerContext, current)
  const animateHeadline = summary.active && !stepsOpen
  const latestImage = latestComputerImage(entries, apiBase, t)
  const variant = summary.active ? "preview" : "summary"
  const follow =
    summary.active && scope.sessionId
      ? {
          apiBase,
          subject: { sessionId: scope.sessionId, turnId: entries[0].turnId },
        }
      : undefined
  const status = summary.failed
    ? "failed"
    : summary.interrupted
      ? "interrupted"
      : summary.active
        ? "active"
        : "completed"

  const openPanel = () => {
    if (onOpenSidePanel) {
      onOpenSidePanel()
      return
    }
    if (follow) {
      dockPicture(follow)
      return
    }
    useWorkspaceStore.getState().addTab("computer")
  }

  return (
    <>
      <Collapsible
        open={stepsOpen}
        onOpenChange={setStepsOpen}
        className="computer-activity"
        data-open={stepsOpen ? "true" : "false"}
      >
        <div
          className="computer-card"
          data-variant={variant}
          data-status={status}
        >
          <div className="computer-card-header">
            {variant === "summary" && latestImage !== undefined ? (
              <button
                type="button"
                className="computer-card-thumb-button"
                aria-label={t("View computer screenshot")}
                aria-haspopup="dialog"
                onClick={() => setLightboxImage(latestImage)}
              >
                <img
                  src={latestImage.src}
                  alt={latestImage.alt}
                  loading="lazy"
                  decoding="async"
                  className="computer-card-thumb"
                />
              </button>
            ) : null}

            <CollapsibleTrigger
              aria-controls={contentId}
              className="computer-card-trigger"
            >
              {variant === "preview" || latestImage === undefined ? (
                <span className="computer-card-icon-wrap" aria-hidden="true">
                  {summary.failed ? (
                    <CircleAlert className="size-4" />
                  ) : (
                    <Monitor className="size-4" />
                  )}
                  {summary.active ? (
                    <span className="computer-card-live-dot" />
                  ) : null}
                </span>
              ) : null}

              <span className="computer-card-copy">
                <span
                  ref={animateHeadline ? sweepActivityLabel : undefined}
                  className={cn(
                    "computer-card-headline",
                    animateHeadline && "tool-running-label",
                  )}
                >
                  {summary.headline}
                </span>
                <span className="computer-card-subtitle">
                  {variant === "summary" ? (
                    <Monitor
                      aria-hidden="true"
                      className="size-3 shrink-0 opacity-80"
                    />
                  ) : null}
                  <span className="computer-card-subtitle-text">
                    {summary.subtitle}
                  </span>
                  {summary.failed || summary.interrupted ? (
                    <span className="computer-card-status-badge">
                      {summary.failed ? t("Failed") : t("Interrupted")}
                    </span>
                  ) : null}
                </span>
              </span>

              <ChevronRight
                aria-hidden="true"
                className="computer-card-chevron"
              />
            </CollapsibleTrigger>

            {follow && supportsComputerPicture() && (
              <button
                type="button"
                className="computer-card-action"
                aria-label={t("Open picture-in-picture")}
                title={t("Open picture-in-picture")}
                onClick={() => void floatPicture(follow)}
              >
                <PictureInPicture2 aria-hidden="true" className="size-4" />
              </button>
            )}
            {!sidePanelOpen ? (
              <button
                type="button"
                className="computer-card-action"
                aria-label={t("Open computer panel")}
                title={t("Open computer panel")}
                onClick={openPanel}
              >
                <PanelRightOpen aria-hidden="true" className="size-3.5" />
              </button>
            ) : null}
          </div>

          {variant === "preview" && latestImage !== undefined ? (
            <div className="computer-card-preview-shell">
              <CrossfadePreviewFrame
                image={latestImage}
                label={t("View computer screenshot")}
                onOpen={() => setLightboxImage(latestImage)}
              />
            </div>
          ) : null}
        </div>

        <TranscriptDisclosureContent
          id={contentId}
          open={stepsOpen}
          className="computer-activity-steps"
        >
          <section
            className="computer-activity-steps-list"
            aria-label={t("Agent activity")}
          >
            {children}
          </section>
        </TranscriptDisclosureContent>
      </Collapsible>

      {lightboxImage !== undefined
        ? createPortal(
            <ImageLightbox
              src={lightboxImage.src}
              name={lightboxImage.alt}
              onClose={() => setLightboxImage(undefined)}
            />,
            document.body,
          )
        : null}
    </>
  )
}

function CrossfadePreviewFrame({
  image,
  label,
  onOpen,
}: Readonly<{
  image: ComputerCaptureImage
  label: string
  onOpen: () => void
}>) {
  const [frames, setFrames] = useState<{
    previous: ComputerCaptureImage | undefined
    current: ComputerCaptureImage
    loadedKey: string | undefined
  }>({
    previous: undefined,
    current: image,
    loadedKey: image.key,
  })

  useEffect(() => {
    setFrames((state) => {
      if (state.current.src === image.src) return state
      return {
        previous: state.current,
        current: image,
        loadedKey: undefined,
      }
    })
  }, [image])

  const currentLoaded = frames.loadedKey === frames.current.key

  return (
    <div className="computer-card-preview-frame">
      <button
        type="button"
        className="computer-card-preview-button"
        aria-label={label}
        aria-haspopup="dialog"
        onClick={onOpen}
      >
        {frames.previous !== undefined ? (
          <img
            src={frames.previous.src}
            alt=""
            aria-hidden="true"
            className="computer-card-preview-image"
            data-layer="previous"
          />
        ) : null}
        <img
          key={frames.current.key}
          src={frames.current.src}
          alt={frames.current.alt}
          decoding="async"
          onLoad={() =>
            setFrames((state) =>
              state.current.key === frames.current.key
                ? {
                    ...state,
                    loadedKey: state.current.key,
                  }
                : state,
            )
          }
          onTransitionEnd={(event) => {
            if (event.propertyName !== "opacity") return
            setFrames((state) =>
              state.current.key === frames.current.key &&
              state.loadedKey === state.current.key
                ? { ...state, previous: undefined }
                : state,
            )
          }}
          className="computer-card-preview-image"
          data-layer="current"
          style={{ opacity: currentLoaded || !frames.previous ? 1 : 0 }}
        />
      </button>
    </div>
  )
}
