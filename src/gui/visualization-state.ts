import type {
  VisualizationAddress,
  VisualizationContent,
  VisualizationEvent,
  VisualizationRestore,
  VisualizationState,
} from "../protocol/visualization.ts"
import { getAppRpcClient } from "./lib/rpc-client.ts"

type Interaction = Extract<VisualizationEvent, { kind: "interaction" }>
type Listener = (snapshot: VisualizationRestore, modelContent: string) => void
type Channel = {
  state: VisualizationState
  listeners: Set<Listener>
  writer?: Listener
}

// Main and side chats share the confirmed state for a single visible version.
// Only a real edit in its originating pane can offer context to that composer.
const channels = new Map<string, Channel>()

export function connectVisualization(
  apiBase: string,
  address: VisualizationAddress,
  initial: VisualizationState,
  restore: Listener,
  offer: (summary: string, revision: number) => void,
  failed: () => void,
) {
  const key = JSON.stringify([
    apiBase,
    address.sessionId,
    address.rolloutId,
    address.turnId,
    address.id,
  ])
  const channel: Channel = channels.get(key) ?? {
    state: initial,
    listeners: new Set(),
  }
  channels.set(key, channel)
  const snapshot = () => ({
    revision: channel.state.revision,
    privateContent: channel.state.content.privateContent,
  })
  function publish(origin?: Listener) {
    const next = snapshot()
    for (const listener of channel.listeners) {
      // The writer may already be dragging a slider again. Acknowledge
      // without overwriting any in-progress edits in that instance.
      listener(
        listener === origin
          ? { revision: next.revision, privateContent: {} }
          : next,
        channel.state.content.modelContent,
      )
    }
  }
  channel.listeners.add(restore)
  if (initial.revision > channel.state.revision) {
    channel.state = initial
    publish()
  } else restore(snapshot(), channel.state.content.modelContent)

  function release() {
    if (!channel.listeners.size && !channel.writer) channels.delete(key)
  }

  let queued: Interaction | undefined
  async function save(edit: Interaction) {
    if (!channel.listeners.has(restore)) return
    if (channel.writer) {
      // A form sends complete snapshots. Collapse a burst from the same
      // mount, but never rebase a second pane's stale edit onto a newer one.
      if (
        channel.writer === restore &&
        edit.revision === channel.state.revision
      ) {
        queued =
          queued?.selection && !edit.selection
            ? {
                ...edit,
                selection: true,
                content: {
                  ...edit.content,
                  modelContent: queued.content.modelContent,
                },
              }
            : edit
      }
      return
    }
    if (edit.revision !== channel.state.revision) {
      restore(snapshot(), channel.state.content.modelContent)
      return
    }
    channel.writer = restore
    let selection = false
    const startingSummary = channel.state.content.modelContent
    // The sender keeps its displayed revision until all its queued writes
    // finish. Advance the database revision independently during the burst.
    let confirmed = channel.state
    queued = edit
    try {
      while (queued) {
        const change: Interaction = queued
        queued = undefined
        selection ||= change.selection
        const { revision, content: previous } = confirmed
        const content: VisualizationContent = {
          privateContent: change.content.privateContent,
          modelContent: change.selection
            ? change.content.modelContent
            : previous.modelContent,
        }
        const result = await getAppRpcClient(apiBase).request(
          "session/visualization/update",
          {
            ...address,
            revision,
            content,
          },
        )
        if (result.state.revision < channel.state.revision) {
          publish()
          return
        }
        confirmed = result.state
        if (!result.updated) {
          channel.state = confirmed
          publish()
          return
        }
      }
      channel.state = confirmed
      const summary = channel.state.content.modelContent
      if (
        selection &&
        startingSummary !== summary &&
        channel.listeners.has(restore)
      )
        offer(summary, channel.state.revision)
      publish(restore)
    } catch {
      if (confirmed.revision > channel.state.revision) channel.state = confirmed
      publish()
      if (channel.listeners.has(restore)) failed()
    } finally {
      queued = undefined
      delete channel.writer
      release()
    }
  }
  return {
    save,
    disconnect() {
      channel.listeners.delete(restore)
      release()
    },
  }
}
