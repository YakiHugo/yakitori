import { createContext, type ReactNode, useContext, useState } from "react"

export const TranscriptVisibilityContext = createContext(true)

// Transcript content can contain expensive Markdown and diff trees. Mount it
// on first use, then hide it without replaying layout animations or discarding
// nested disclosure state on every click.
export function TranscriptDisclosureContent({
  id,
  open,
  className,
  children,
  refreshWhenClosed = false,
}: Readonly<{
  id: string
  open: boolean
  className?: string
  children: ReactNode
  refreshWhenClosed?: boolean
}>) {
  const parentVisible = useContext(TranscriptVisibilityContext)
  const [rendered, setRendered] = useState(() => (open ? children : null))
  // Keep the last visible tree while closed: stream deltas should not parse
  // hidden Markdown. Reopening reconciles it with the latest content.
  // A completed turn removes its answer from an already-mounted process tree.
  // Refresh that projection without remounting tools or eagerly mounting history.
  if (
    (open || (refreshWhenClosed && rendered !== null)) &&
    rendered !== children
  )
    setRendered(children)
  return (
    <div id={id} className={className} hidden={!open} aria-hidden={!open}>
      <TranscriptVisibilityContext value={open && parentVisible}>
        {rendered}
      </TranscriptVisibilityContext>
    </div>
  )
}
