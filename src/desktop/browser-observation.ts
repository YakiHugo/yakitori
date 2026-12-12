import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { WebContents } from "electron"
import {
  type BrowserCaptureRequest,
  type BrowserChooserRequest,
  BrowserControlError,
  type BrowserDialogRequest,
  type BrowserDirectoryUploadRequest,
  type BrowserDragRequest,
  type BrowserKeyRequest,
  type BrowserPointerRequest,
  type BrowserReadOptions,
  type BrowserSelectRequest,
  type BrowserTextInputRequest,
  type BrowserUploadRequest,
} from "../protocol/desktop-browser.ts"
import type { JsonObject } from "../protocol/events.ts"
import { isBrowserNavigation } from "../protocol/workspace-browser-url.ts"
import {
  type BrowserControlReference,
  type BrowserDocumentIdentity,
  browserAccessibility,
  browserSnapshotNodeLimit,
  documentIdentity,
} from "./browser-accessibility.ts"
import { type BrowserPageImage, captureBrowserPage } from "./browser-capture.ts"
import { BrowserFileChooser } from "./browser-chooser.ts"
import { BrowserDialogs } from "./browser-dialogs.ts"
import {
  readBrowserTextBlocks,
  readBrowserTextPage,
  sampleBrowserPageContent,
  scanBrowserControls,
} from "./browser-dom.ts"
import { setBrowserDirectory } from "./browser-directory.ts"
import { BrowserDrag } from "./browser-drag.ts"
import { clearBrowserFiles, inspectBrowserFiles } from "./browser-files.ts"
import { BrowserPageFocus } from "./browser-focus.ts"
import { BrowserFrames } from "./browser-frames.ts"
import {
  BrowserInteractionEffects,
  type BrowserObservedInteraction,
  browserScrollReceipt,
  sampleBrowserScroll,
} from "./browser-interaction-effect.ts"
import { browserKeyStroke } from "./browser-key.ts"
import { BrowserPendingMutations } from "./browser-mutations.ts"
import { BrowserFramePointer, BrowserPointerTarget } from "./browser-pointer.ts"
import {
  type BrowserDocumentScope,
  type BrowserFrameReadMethod,
  type BrowserProtocolCommand,
  isBrowserFrameReadMethod,
} from "./browser-protocol.ts"
import {
  selectBrowserOptions,
  verifyBrowserSelection,
} from "./browser-select.ts"
import { BrowserFrameSessions } from "./browser-sessions.ts"
import type { BrowserTelemetry } from "./browser-telemetry.ts"
import {
  readBrowserTextControl,
  setBrowserInputValue,
} from "./browser-text-input.ts"

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Chromium returned invalid browser observation data.")
  return value as Record<string, unknown>
}

// A reference from a different tab must never resolve in this one, even when
// both tabs are showing the same page under the same turn.
let nextElementReference = 0

function sameDocument(
  left: BrowserDocumentIdentity,
  right: BrowserDocumentIdentity,
): boolean {
  return (
    left.frameId === right.frameId &&
    left.documentId === right.documentId &&
    left.url === right.url
  )
}

type ObservedViewport = Pick<BrowserPageImage["capture"], "zoom" | "source">

function checkViewport(
  observed: ObservedViewport,
  current: Record<string, unknown>,
  zoom: number,
) {
  const { x, y, width, height } = observed.source
  if (
    observed.zoom !== zoom ||
    current.pageX !== x ||
    current.pageY !== y ||
    current.clientWidth !== width ||
    current.clientHeight !== height
  )
    throw new BrowserControlError(
      "browser_target_changed",
      "The viewport moved, resized or changed zoom. Capture it again before using coordinates.",
    )
}

export class BrowserDocumentConnection {
  #closed = false
  readonly #lifetime = new AbortController()
  #releasingInput: Promise<void> | undefined
  #heldInputs: Readonly<{
    method: "Input.dispatchKeyEvent" | "Input.dispatchMouseEvent"
    params: Record<string, unknown>
  }>[] = []
  #references = new Map<string, BrowserControlReference>()
  #mainObservation:
    | { document: BrowserDocumentIdentity; viewport?: ObservedViewport }
    | undefined
  readonly #contents: WebContents
  readonly #debug: WebContents["debugger"]
  readonly #sessions: BrowserFrameSessions
  readonly #dialogs: BrowserDialogs
  readonly #effects = new BrowserInteractionEffects()
  readonly #drag: BrowserDrag
  readonly #pointerFocus = new BrowserPageFocus()
  #preparedDrag: { id: string; reference: BrowserControlReference } | undefined
  readonly #chooser: BrowserFileChooser
  readonly #frameCatalog: BrowserFrames
  readonly #mutations: BrowserPendingMutations
  readonly #viewReady: (signal: AbortSignal) => Promise<void>
  readonly #telemetry: BrowserTelemetry | undefined
  #recordingNetwork = false
  readonly #networkMessage = (_event: unknown, method: string, data: unknown) =>
    this.#telemetry?.receive(method, data)
  readonly #detached = () => {
    this.#closed = true
    this.#lifetime.abort(
      new BrowserControlError(
        "browser_unavailable",
        "The owned debugger disconnected.",
      ),
    )
    this.#references.clear()
    this.#frameCatalog.close()
    this.#sessions.close()
    this.#chooser.close()
    this.#dialogs.disconnected()
    this.#debug.off("message", this.#networkMessage)
  }

  constructor(
    contents: WebContents,
    viewReady: (signal: AbortSignal) => Promise<void> = async (signal) => {
      signal.throwIfAborted()
    },
    options: {
      telemetry?: BrowserTelemetry
      allowBlank?: boolean
      waitForContent?: boolean
    } = {},
  ) {
    this.#contents = contents
    this.#viewReady = viewReady
    this.#telemetry = options.telemetry
    this.#mutations = new BrowserPendingMutations(() => contents.isDestroyed())
    const debug = contents.debugger
    this.#debug = debug
    if (
      contents.isDestroyed() ||
      !(
        isBrowserNavigation(contents.getURL()) ||
        ((options.allowBlank || options.waitForContent) &&
          ["", "about:blank"].includes(contents.getURL()))
      ) ||
      (!options.waitForContent && contents.isLoadingMainFrame())
    )
      throw new BrowserControlError(
        "browser_unready",
        "Wait for this browser tab to finish loading before observing it.",
      )
    if (debug.isAttached() || contents.isDevToolsOpened())
      throw new BrowserControlError(
        "browser_busy",
        "Another debugger is attached to this tab. Close its DevTools before observing it.",
      )
    try {
      debug.attach("1.3")
    } catch (cause) {
      throw new BrowserControlError(
        "browser_unavailable",
        cause instanceof Error ? cause.message : String(cause),
      )
    }
    this.#sessions = new BrowserFrameSessions(debug)
    this.#chooser = new BrowserFileChooser(debug)
    this.#dialogs = new BrowserDialogs(debug)
    this.#drag = new BrowserDrag(debug)
    this.#frameCatalog = new BrowserFrames(this.#sessions)
    debug.on("detach", this.#detached)
  }

  async enableNetwork(signal: AbortSignal): Promise<void> {
    if (!this.#telemetry || this.#recordingNetwork) return
    this.#debug.on("message", this.#networkMessage)
    try {
      await this.#read(signal, async (command) => {
        await command("Page.enable")
        this.#telemetry?.startNetworkAttachment()
        await command("Network.enable", {
          maxTotalBufferSize: 1024 * 1024,
          maxResourceBufferSize: 64 * 1024,
        })
      })
      this.#recordingNetwork = true
    } finally {
      if (!this.#recordingNetwork)
        this.#debug.off("message", this.#networkMessage)
    }
  }

  async network(
    offset: number | undefined,
    requestId: string | undefined,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const telemetry = this.#telemetry
    if (!telemetry) return { entries: [] }
    await this.enableNetwork(signal)
    return this.#read(signal, (command) =>
      telemetry.network(command, offset, requestId),
    )
  }

  get closed(): boolean {
    return this.#closed || this.#contents.isDestroyed()
  }

  #issueReference(): string {
    return `e${++nextElementReference}`
  }
  allowNavigationUnload(fromUrl: string): boolean {
    return this.#dialogs.allowNavigationUnload(fromUrl)
  }

  assertInputIdle(): void {
    this.#mutations.assertCompleted()
    if (
      this.#heldInputs.length ||
      this.#drag.active ||
      this.#pointerFocus.active
    )
      throw new BrowserControlError(
        "browser_cleanup_failed",
        "Confirm held-input cleanup before changing the browser view or sending more input.",
      )
  }

  async #releaseInput(): Promise<void> {
    if (this.#releasingInput) return this.#releasingInput
    // Read cancellation and turn cleanup can request release concurrently.
    // Install the shared promise before dispatching any owned key/button-up.
    const release = Promise.resolve().then(async () => {
      if (!this.#contents.isDestroyed()) await this.#dialogs.settle()
      this.#mutations.assertCompleted()
      await this.#drag.settle(this.#contents.isDestroyed())
      while (this.#heldInputs.length) {
        const held = this.#heldInputs.at(-1)
        if (!held) throw new Error("Missing owned held input.")
        const contents = this.#contents
        if (contents.isDestroyed()) {
          this.#heldInputs.length = 0
          await this.#drag.cleanup(true)
          await this.#pointerFocus.cleanup(true)
          return
        }
        if (this.closed || !this.#debug.isAttached())
          throw new BrowserControlError(
            "browser_cleanup_failed",
            "The debugger disconnected with an unconfirmed held input. Close this browser target before resuming input.",
          )
        try {
          await this.#mutations.run(
            () =>
              this.#debug.sendCommand(held.method, held.params).then(() => {
                // A late positive release acknowledgement still retires this
                // release. Retrying cleanup must never repeat an applied key-up.
                if (this.#heldInputs.at(-1) === held) this.#heldInputs.pop()
                else if (!contents.isDestroyed())
                  throw new Error(
                    "Held input changed before its release acknowledgement.",
                  )
              }),
            this.#mutationDeadline(),
          )
        } catch (cause) {
          throw new BrowserControlError(
            "browser_cleanup_failed",
            "The held browser input could not be released: " +
              (cause instanceof Error ? cause.message : String(cause)),
          )
        }
      }
      // Keep the page focus override until the owned mouse-up is acknowledged.
      await this.#drag.cleanup(this.#contents.isDestroyed())
    })
    this.#releasingInput = release
    try {
      await release
    } finally {
      if (this.#releasingInput === release) this.#releasingInput = undefined
    }
  }

  async close(): Promise<void> {
    await this.#releaseInput()
    await this.#pointerFocus.cleanup(this.#contents.isDestroyed())
    this.#mutations.assertCompleted()
    if (!this.#contents.isDestroyed()) await this.#dialogs.disarm()
    if (!this.closed && this.#debug.isAttached()) {
      try {
        await this.#chooser.disarm((method, params, sessionId) =>
          this.#chooserCommand(method, params, sessionId),
        )
      } catch (cause) {
        throw new BrowserControlError(
          "browser_cleanup_failed",
          "File chooser interception did not confirm cleanup.",
          { cause },
        )
      }
    }
    if (!this.closed && this.#debug.isAttached()) this.#debug.detach()
    this.#closed = true
    this.#lifetime.abort(
      new BrowserControlError(
        "browser_unavailable",
        "The owned browser connection closed.",
      ),
    )
    this.#references.clear()
    this.#debug.off("detach", this.#detached)
    this.#debug.off("message", this.#networkMessage)
    this.#frameCatalog.close()
    this.#sessions.close()
    this.#chooser.close()
    this.#dialogs.close(this.#contents.isDestroyed())
    this.#drag.close()
    this.#preparedDrag = undefined
  }

  async #read<T>(
    signal: AbortSignal,
    run: (command: BrowserProtocolCommand) => Promise<T>,
    duringInput = false,
  ): Promise<T> {
    signal.throwIfAborted()
    this.#mutations.assertCompleted()
    if ((this.#heldInputs.length || this.#drag.active) && !duringInput)
      throw new BrowserControlError(
        "browser_cleanup_failed",
        "Confirm held-input cleanup before observing again.",
      )
    const debug = this.#debug
    if (this.closed || !debug.isAttached())
      throw new BrowserControlError(
        "browser_unavailable",
        "The owned debugger disconnected. Observe the target again.",
      )
    const deadline = AbortSignal.any([
      signal,
      this.#lifetime.signal,
      AbortSignal.timeout(10_000),
    ])
    let rejectAbort: (cause: unknown) => void = () => {}
    const aborted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject
    })
    const abort = () => {
      // Read-only work can detach, but any outstanding input state must first
      // release successfully. No cancellation path detaches a held key.
      void this.close().then(
        () =>
          rejectAbort(
            new BrowserControlError(
              "browser_cancelled",
              "Browser read stopped or exceeded its 10-second operation safety deadline.",
            ),
          ),
        rejectAbort,
      )
    }
    deadline.addEventListener("abort", abort, { once: true })
    const command = async (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
    ) => {
      if (deadline.aborted) {
        abort()
        return aborted
      }
      const send: BrowserProtocolCommand = (name, args, session) =>
        debug.sendCommand(name, args, session)
      const pending: Promise<unknown> = (
        sessionId !== undefined && isBrowserFrameReadMethod(method)
          ? this.#sessions.readInSession(send, method, params, sessionId)
          : send(method, params, sessionId)
      )
        .then((value) => (deadline.aborted ? aborted : value))
        .catch((cause: unknown) => {
          if (deadline.aborted) return aborted
          if (cause instanceof BrowserControlError) throw cause
          throw new BrowserControlError(
            "browser_protocol_error",
            cause instanceof Error ? cause.message : String(cause),
          )
        })
      return Promise.race([pending, aborted])
    }
    try {
      if (deadline.aborted) abort()
      return await Promise.race([run(command), aborted])
    } finally {
      deadline.removeEventListener("abort", abort)
    }
  }

  #inputReadCommand(
    method: BrowserFrameReadMethod,
    params: Record<string, unknown>,
    signal: AbortSignal,
    sessionId?: string,
  ): Promise<unknown> {
    // Input reads may run between acknowledged modifier presses. Cancellation
    // first releases those inputs and closes the owned debugger; mutations
    // continue to await their protocol acknowledgement in #inputCommand.
    return this.#read(
      signal,
      (command) => command(method, params, sessionId),
      true,
    )
  }

  async frames(offset: number, signal: AbortSignal): Promise<JsonObject> {
    return this.#read(signal, async (command) => {
      const pinned = new Set(
        [...this.#references.values()].flatMap((reference) =>
          reference.frame ? [reference.frame.reference] : [],
        ),
      )
      const { result, root } = await this.#frameCatalog.list(
        command,
        offset,
        pinned,
      )
      if (this.#contents.isDestroyed() || this.#contents.getURL() !== root.url)
        throw new BrowserControlError(
          "browser_target_changed",
          "The main document changed while listing frames.",
        )
      return result
    })
  }

  async #readDocumentText(
    expression: string,
    signal: AbortSignal,
    frameReference?: string,
  ) {
    return this.#read(signal, async (command) => {
      const selection = frameReference
        ? await this.#frameCatalog.resolve(frameReference, command)
        : undefined
      const sessionId = selection?.frame.sessionId
      const before =
        selection?.frame.document ??
        documentIdentity(await command("Page.getFrameTree"))
      const root = selection?.root ?? before
      if (!isBrowserNavigation(root.url))
        throw new BrowserControlError(
          "browser_unready",
          "A loaded HTTP(S) page is required to read text.",
        )
      const world = object(
        await command(
          "Page.createIsolatedWorld",
          {
            frameId: before.frameId,
            worldName: "yakitori-browser-observation",
          },
          sessionId,
        ),
      )
      if (typeof world.executionContextId !== "number")
        throw new Error("Missing browser text world.")
      const evaluated = object(
        await command(
          "Runtime.evaluate",
          {
            contextId: world.executionContextId,
            returnByValue: true,
            expression,
          },
          sessionId,
        ),
      )
      const value = object(object(evaluated.result).value)
      const after = frameReference
        ? (await this.#frameCatalog.resolve(frameReference, command)).frame
            .document
        : documentIdentity(await command("Page.getFrameTree"))
      if (
        !sameDocument(before, after) ||
        this.#contents.isDestroyed() ||
        this.#contents.getURL() !== root.url
      )
        throw new BrowserControlError(
          "browser_target_changed",
          "The document changed while reading text.",
        )
      return { value, document: after }
    })
  }

  async text(
    input: { offset?: number; limit?: number; frameReference?: string },
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const offset = input.offset ?? 0
    const { value } = await this.#readDocumentText(
      `(${readBrowserTextBlocks.toString()})(${offset},${input.limit ?? 80})`,
      signal,
      input.frameReference,
    )
    if (
      !Array.isArray(value.blocks) ||
      !value.blocks.every((block) => typeof block === "string")
    )
      throw new Error("Invalid browser text blocks.")
    return {
      text: value.blocks.join("\n\n"),
      offset,
      truncated: value.truncated === true,
      ...(typeof value.nextOffset === "number"
        ? { nextOffset: value.nextOffset }
        : {}),
    }
  }

  async readPage(
    input: BrowserReadOptions,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const { selector, offset = 0, maxChars = 4096 } = input
    const { value, document } = await this.#readDocumentText(
      `(${readBrowserTextPage.toString()})(${JSON.stringify({ selector, offset, maxChars })})`,
      signal,
    )
    if (typeof value.text !== "string")
      throw new Error("Missing rendered browser text.")
    return {
      url: document.url.slice(0, 8192),
      text: value.text,
      offset,
      ...(typeof value.nextOffset === "number"
        ? { nextOffset: value.nextOffset }
        : {}),
      ...(typeof value.hint === "string" ? { hint: value.hint } : {}),
    }
  }

  async #pageContentSample(
    signal: AbortSignal,
    frameReference: string | undefined,
    includeText: boolean,
  ) {
    const contents = this.#contents
    if (contents.isDestroyed())
      throw new BrowserControlError(
        "browser_target_changed",
        "The tab closed while waiting for content.",
      )
    const url = contents.getURL()
    if (url === "" || url === "about:blank") return
    if (!isBrowserNavigation(url))
      throw new BrowserControlError(
        "browser_unready",
        "Reading requires an HTTP(S) document.",
      )
    try {
      const { value, document } = await this.#readDocumentText(
        `(${sampleBrowserPageContent.toString()})(${includeText})`,
        signal,
        frameReference,
      )
      const { state, length, placeholder } = value
      if (
        typeof length !== "number" ||
        typeof state !== "string" ||
        typeof placeholder !== "boolean"
      )
        throw new Error("Invalid browser readiness sample.")
      // The old page can still report 'complete' until navigation commits.
      if (
        state === "interactive" ||
        (state === "complete" && !contents.isLoadingMainFrame())
      )
        return { document, length, placeholder }
    } catch (cause) {
      // Chromium can replace the sampled frame or world between CDP commands.
      if (
        cause instanceof BrowserControlError &&
        (cause.code === "browser_target_changed" ||
          cause.code === "browser_unready" ||
          (cause.code === "browser_protocol_error" &&
            /(?:execution context was destroyed|cannot find context with specified id|no frame with given id)/i.test(
              cause.message,
            )))
      )
        return
      throw cause
    }
  }

  async waitForPageContent(
    signal: AbortSignal,
    frameReference?: string,
    purpose: "text" | "snapshot" = "text",
  ): Promise<BrowserDocumentIdentity> {
    const contents = this.#contents
    const timeoutMs = 5000,
      pollMs = 150
    const timeout = AbortSignal.timeout(timeoutMs)
    const probeSignal = AbortSignal.any([signal, timeout])
    // Leave one probe interval before the hard deadline to return a *current*
    // sample even on a legitimately empty page or a persistent interstitial.
    const finalProbeAt = performance.now() + timeoutMs - pollMs
    let previous: { documentId: string; length: number } | undefined
    try {
      while (!timeout.aborted) {
        signal.throwIfAborted()
        const finalProbe = performance.now() >= finalProbeAt
        const sample = await this.#pageContentSample(
          probeSignal,
          frameReference,
          purpose === "text",
        )
        if (
          sample &&
          (purpose === "snapshot" ||
            finalProbe ||
            (sample.length > 0 &&
              !sample.placeholder &&
              (sample.length >= 256 ||
                (previous?.documentId === sample.document.documentId &&
                  previous.length === sample.length))))
        )
          return sample.document
        if (finalProbe) break
        previous = sample && {
          documentId: sample.document.documentId,
          length: sample.length,
        }
        await delay(
          Math.max(0, Math.min(pollMs, finalProbeAt - performance.now())),
          undefined,
          { signal },
        )
      }
      signal.throwIfAborted()
      throw new BrowserControlError(
        "browser_unready",
        "No readable HTTP(S) document became ready within five seconds.",
      )
    } catch (cause) {
      if (
        !this.closed &&
        (contents.isDestroyed() ||
          contents.isLoadingMainFrame() ||
          !isBrowserNavigation(contents.getURL()))
      )
        await this.close()
      if (
        cause instanceof BrowserControlError &&
        cause.code === "browser_cancelled" &&
        timeout.aborted &&
        !signal.aborted
      )
        throw new BrowserControlError(
          "browser_unready",
          "The renderer did not respond while waiting for content.",
          { cause },
        )
      throw cause
    }
  }

  async matchesWait(
    until: "text" | "text_gone" | "ref_or_role",
    value: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    return this.#read(signal, async (command) => {
      if (until === "ref_or_role") {
        const reference = this.#references.get(value)
        if (!reference && /^e[1-9][0-9]{0,15}$/.test(value)) return false
        let document: BrowserControlReference["document"]
        if (reference?.frame) {
          try {
            document = (
              await this.#frameCatalog.resolve(
                reference.frame.reference,
                command,
              )
            ).frame.document
          } catch (cause) {
            if (
              cause instanceof BrowserControlError &&
              cause.code === "browser_frame_stale"
            )
              return false
            throw cause
          }
        } else document = documentIdentity(await command("Page.getFrameTree"))
        if (reference && reference.document.documentId !== document.documentId)
          return false
        const result = object(
          await command(
            "Accessibility.getFullAXTree",
            {
              frameId: document.frameId,
              depth: 8,
            },
            reference?.frame?.sessionId,
          ),
        )
        if (!Array.isArray(result.nodes))
          throw new Error("Missing accessibility nodes during wait.")
        return result.nodes.some((raw) => {
          const node = object(raw)
          return (
            node.ignored !== true &&
            (reference
              ? reference.backendNodeId === node.backendDOMNodeId
              : node.role !== undefined && object(node.role).value === value)
          )
        })
      }
      const document = documentIdentity(await command("Page.getFrameTree"))
      const world = object(
        await command("Page.createIsolatedWorld", {
          frameId: document.frameId,
          worldName: "yakitori-browser-observation",
        }),
      )
      const response = object(
        await command("Runtime.evaluate", {
          contextId: world.executionContextId,
          returnByValue: true,
          expression: `(() => { const text = document.body?.innerText ?? ""; return { found: text.slice(0, 65536).includes(${JSON.stringify(value)}), complete: text.length <= 65536 }; })()`,
        }),
      )
      const result = object(object(response.result).value)
      return until === "text"
        ? result.found === true
        : result.found === false && result.complete === true
    })
  }

  async observe(
    signal: AbortSignal,
    frameReference?: string,
    options: Readonly<{
      interactiveOnly?: boolean
      scopeRef?: string
      waitForContent?: true
    }> = {},
  ): Promise<JsonObject> {
    await this.enableNetwork(signal)
    const scoped = options.scopeRef
      ? this.#references.get(options.scopeRef)
      : undefined
    if (options.scopeRef && !scoped)
      throw new BrowserControlError(
        "browser_reference_stale",
        "The snapshot scope reference is no longer available.",
      )
    frameReference ??= scoped?.frame?.reference
    const previous = scoped ? this.#references : undefined
    const lastObservation = this.#mainObservation
    this.#references = new Map()
    this.#mainObservation = undefined
    // A canvas, icon-only form or embedded application can be interactive
    // without ever having rendered text in the main document.
    const ready = options.waitForContent
      ? await this.waitForPageContent(signal, frameReference, "snapshot")
      : undefined
    const contents = this.#contents
    return this.#read(signal, async (command) => {
      const selected = frameReference
        ? await this.#frameCatalog.resolve(frameReference, command)
        : undefined
      const before =
        selected?.frame.document ??
        documentIdentity(await command("Page.getFrameTree"))
      const root = selected?.root ?? before
      if (ready && !sameDocument(ready, before))
        throw new BrowserControlError(
          "browser_target_changed",
          "The ready document changed before the snapshot.",
        )
      if (
        scoped &&
        (!sameDocument(scoped.document, before) ||
          scoped.frame?.sessionId !== selected?.frame.sessionId)
      )
        throw new BrowserControlError(
          "browser_reference_stale",
          "The scope reference belongs to a different document.",
        )
      const axTree = object(
        await command(
          "Accessibility.getFullAXTree",
          { frameId: before.frameId, depth: 8 },
          selected?.frame.sessionId,
        ),
      )
      const needsDom =
        Array.isArray(axTree.nodes) &&
        axTree.nodes.some((raw) => {
          const node = object(raw)
          return (
            node.ignored === true ||
            (node.role !== undefined &&
              ["generic", "RootWebArea", "Date", "Time"].includes(
                String(object(node.role).value),
              ))
          )
        })
      let dom: Awaited<ReturnType<typeof scanBrowserControls>> = []
      if (needsDom) {
        const group = `yakitori_${randomUUID()}`
        try {
          dom = await scanBrowserControls(
            command,
            before.frameId,
            group,
            selected?.frame.sessionId,
          )
        } finally {
          if (!this.closed)
            await this.#sessions.releaseObjects(
              group,
              command,
              selected?.frame.sessionId,
            )
        }
      }
      const priorTokens = new Map<number, string>()
      if (previous) {
        for (const [token, ref] of previous)
          if (
            sameDocument(ref.document, before) &&
            ref.frame?.sessionId === selected?.frame.sessionId
          )
            priorTokens.set(ref.backendNodeId, token)
      }
      const { nodes, references, outline, truncated } = browserAccessibility(
        axTree,
        before,
        (id) => priorTokens.get(id) ?? this.#issueReference(),
        {
          ...(options.interactiveOnly === undefined
            ? {}
            : { interactiveOnly: options.interactiveOnly }),
          ...(scoped ? { scopeBackendId: scoped.backendNodeId } : {}),
          dom,
        },
      )
      const after = frameReference
        ? (await this.#frameCatalog.resolve(frameReference, command)).frame
            .document
        : documentIdentity(await command("Page.getFrameTree"))
      if (
        !sameDocument(before, after) ||
        contents.isDestroyed() ||
        contents.getURL() !== root.url
      )
        throw new BrowserControlError(
          "browser_target_changed",
          "The browser navigated during observation. List and observe the current target again.",
        )
      signal.throwIfAborted()
      if (selected && before.frameId !== root.frameId && frameReference) {
        const frame = {
          reference: frameReference,
          ...(selected.frame.sessionId
            ? { sessionId: selected.frame.sessionId }
            : {}),
        }
        for (const [token, reference] of references)
          references.set(token, { ...reference, frame })
      }
      // Keep the current scope plus at most one snapshot's worth of siblings.
      // Input still resolves the exact backend node and rechecks its document.
      if (previous) {
        let retained = 0
        for (const token of priorTokens.values()) {
          if (references.has(token)) continue
          const reference = previous.get(token)
          if (reference) references.set(token, reference)
          if (++retained === browserSnapshotNodeLimit) break
        }
      }
      this.#references = references
      // A fresh AX outline carries no pixel geometry. Preserve the bounds of
      // an earlier viewport screenshot until a new image replaces it.
      this.#mainObservation =
        lastObservation?.viewport &&
        sameDocument(lastObservation.document, root)
          ? lastObservation
          : { document: root }
      return {
        document: { ...after, url: after.url.slice(0, 8192) },
        ...(frameReference
          ? {
              frameReference,
              mainDocument: { ...root, url: root.url.slice(0, 8192) },
            }
          : {}),
        nodes,
        outline,
        ...(this.#telemetry ? { consoleErrors: this.#telemetry.errors } : {}),
        truncated,
        depth: 8,
        urlTruncated: after.url.length > 8192,
      }
    })
  }

  async capture(
    input: BrowserCaptureRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    const contents = this.#contents
    if (contents.isLoadingMainFrame())
      throw new BrowserControlError(
        "browser_unready",
        "Wait for this document to finish loading before capturing it.",
      )
    return this.#read(signal, async (command) => {
      const before = documentIdentity(await command("Page.getFrameTree"))
      if (contents.isDestroyed())
        throw new BrowserControlError(
          "browser_unavailable",
          "The browser target closed during capture.",
        )
      const zoom = contents.getZoomFactor()
      const image =
        input.mode === "ref"
          ? await this.#captureReference(input, command, signal, zoom)
          : await captureBrowserPage(input, command, zoom)
      if (input.mode === "viewport") {
        const metrics = object(await command("Page.getLayoutMetrics"))
        checkViewport(image.capture, object(metrics.cssVisualViewport), zoom)
      }
      const after = documentIdentity(await command("Page.getFrameTree"))
      if (
        !sameDocument(before, after) ||
        contents.isDestroyed() ||
        contents.getURL() !== after.url ||
        contents.getZoomFactor() !== zoom
      )
        throw new BrowserControlError(
          "browser_target_changed",
          "The browser document or zoom changed during capture. Inspect the current document before capturing again.",
        )
      if (input.mode === "viewport") {
        const { zoom, source } = image.capture
        this.#mainObservation = { document: after, viewport: { zoom, source } }
      }
      return {
        ...image,
        document: { ...after, url: after.url.slice(0, 8192) },
        urlTruncated: after.url.length > 8192,
      }
    })
  }

  async #captureReference(
    input: Extract<BrowserCaptureRequest, { mode: "ref" }>,
    command: BrowserProtocolCommand,
    signal: AbortSignal,
    zoom: number,
  ): Promise<BrowserPageImage> {
    const reference = this.#references.get(input.reference)
    if (!reference)
      throw new BrowserControlError(
        "browser_reference_stale",
        "Take a snapshot before capturing an element.",
      )
    const group = `yakitori_${randomUUID()}`
    const address = await this.#verifyDocument(reference, signal)
    const read: BrowserProtocolCommand = (method, params, sessionId) =>
      command(method, params, sessionId)
    const frame = address
      ? new BrowserFramePointer(address.path, read, read, group)
      : undefined
    try {
      const objectId = await this.#resolveReference(reference, group, signal)
      const reply = object(
        await command(
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: `function() {
          if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document) return null;
          const {left, top, right, bottom} = Element.prototype.getBoundingClientRect.call(this);
          return { left, top, right, bottom, width: innerWidth, height: innerHeight };
        }`,
          },
          reference.frame?.sessionId,
        ),
      )
      const rect = object(reply.result).value
      if (!rect)
        throw new BrowserControlError(
          "browser_reference_stale",
          "The screenshot element no longer exists.",
        )
      const { left, top, right, bottom, width, height } = object(rect)
      if (
        typeof left !== "number" ||
        typeof top !== "number" ||
        typeof right !== "number" ||
        typeof bottom !== "number" ||
        typeof width !== "number" ||
        typeof height !== "number"
      )
        throw new Error("Chromium returned no element rectangle.")
      const x0 = frame ? Math.max(0, left) : left,
        x1 = frame ? Math.min(width, right) : right
      const y0 = frame ? Math.max(0, top) : top,
        y1 = frame ? Math.min(height, bottom) : bottom
      if (x1 <= x0 || y1 <= y0)
        throw new BrowserControlError(
          "browser_capture_size",
          "The element has no visible area in its document.",
        )
      await frame?.prepare(false)
      const corners = [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x0, y: y1 },
        { x: x1, y: y1 },
      ]
      const points = frame
        ? await Promise.all(corners.map((point) => frame.project(point, false)))
        : corners
      const metrics = object(await command("Page.getLayoutMetrics"))
      const viewport = object(metrics.cssVisualViewport),
        content = object(metrics.cssContentSize)
      if (
        typeof viewport.pageX !== "number" ||
        typeof viewport.pageY !== "number" ||
        typeof content.width !== "number" ||
        typeof content.height !== "number"
      )
        throw new Error("Chromium returned no document dimensions.")
      const x = Math.max(
        0,
        Math.min(...points.map((point) => point.x)) + viewport.pageX,
      )
      const y = Math.max(
        0,
        Math.min(...points.map((point) => point.y)) + viewport.pageY,
      )
      const clip = {
        x,
        y,
        width:
          Math.min(
            content.width,
            Math.max(...points.map((point) => point.x)) + viewport.pageX,
          ) - x,
        height:
          Math.min(
            content.height,
            Math.max(...points.map((point) => point.y)) + viewport.pageY,
          ) - y,
      }
      if (clip.width <= 0 || clip.height <= 0)
        throw new BrowserControlError(
          "browser_capture_size",
          "The element is outside the captured document.",
        )
      const image = await captureBrowserPage(
        { action: "capture", target: input.target, mode: "clip", clip },
        command,
        zoom,
      )
      await this.#verifyDocument(reference, signal)
      return {
        ...image,
        capture: {
          ...image.capture,
          mode: "ref",
          ref: input.reference,
        },
      }
    } finally {
      await Promise.all(
        [
          ...new Set([reference.frame?.sessionId, ...(frame?.sessions ?? [])]),
        ].map((sessionId) =>
          this.#sessions.releaseObjects(
            group,
            (method, params, id) => this.#debug.sendCommand(method, params, id),
            sessionId,
          ),
        ),
      )
    }
  }

  async fileTarget(token: string, signal: AbortSignal): Promise<JsonObject> {
    const reference = this.#references.get(token)
    if (!reference)
      throw new BrowserControlError(
        "browser_reference_stale",
        "Take a snapshot before selecting a file control.",
      )
    const group = `yakitori_${randomUUID()}`
    const sessionId = reference.frame?.sessionId
    try {
      const objectId = await this.#resolveReference(reference, group, signal)
      const reply = object(
        await this.#inputReadCommand(
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: `function() {
          if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document) return null;
          const fileInput = this instanceof HTMLInputElement && this.type === 'file';
          return { fileInput, directory: fileInput && this.webkitdirectory };
        }`,
          },
          signal,
          sessionId,
        ),
      )
      const value = object(reply.result).value
      if (!value)
        throw new BrowserControlError(
          "browser_reference_stale",
          "The file control no longer exists.",
        )
      const { fileInput, directory } = object(value)
      await this.#verifyDocument(reference, signal)
      return {
        fileInput: fileInput === true,
        directory: directory === true,
        fromUrl: reference.document.url,
        ...(reference.frame
          ? { frameReference: reference.frame.reference }
          : {}),
      }
    } finally {
      await this.#sessions.releaseObjects(
        group,
        (method, params, id) => this.#debug.sendCommand(method, params, id),
        sessionId,
      )
    }
  }

  #consumeReference(
    token: string,
    kind: "element" | "text",
  ): BrowserControlReference {
    this.assertInputIdle()
    const reference = this.#references.get(token)
    this.#preparedDrag = undefined
    if (!reference || (kind === "text" && !reference.editable) || this.closed)
      throw new BrowserControlError(
        "browser_reference_stale",
        "Observe this document again before typing or clicking.",
      )
    return reference
  }

  #mutationLifetime(sessionId?: string): AbortSignal {
    return sessionId === undefined
      ? this.#lifetime.signal
      : AbortSignal.any([
          this.#lifetime.signal,
          this.#sessions.sessionClosed(sessionId),
        ])
  }

  #mutationDeadline(sessionId?: string): AbortSignal {
    // A modal dialog or stalled renderer can leave a native command unresolved.
    // Bound the caller's wait, retaining unknown effects until ACK/target death.
    // Ten seconds is a per-command safety boundary, not a product action quota.
    return AbortSignal.any([
      this.#mutationLifetime(sessionId),
      AbortSignal.timeout(10_000),
    ])
  }

  async #inputCommand(
    method: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
    sessionId?: string,
  ): Promise<unknown> {
    signal.throwIfAborted()
    if (this.closed)
      throw new BrowserControlError(
        "browser_unavailable",
        "The owned debugger disconnected.",
      )
    // DOM/Runtime commands can target a frame session. Browser input belongs
    // to the root page's focused widget, even for out-of-process iframes.
    // That release channel survives child renderer navigation.
    if (sessionId !== undefined && method.startsWith("Input."))
      throw new Error("Browser input must use the owned root session.")
    // Ordinary cancellation still waits for acknowledgement. A lost original
    // session can report promptly, but unconfirmed mutations prevent cleanup.
    const closed = this.#mutationDeadline(sessionId)
    try {
      const result = await this.#mutations.run(
        () => this.#debug.sendCommand(method, params, sessionId),
        closed,
      )
      await this.#dialogs.settle()
      return result
    } catch (cause) {
      if (cause instanceof BrowserControlError) throw cause
      throw new BrowserControlError(
        "browser_protocol_error",
        cause instanceof Error ? cause.message : String(cause),
      )
    }
  }

  async #chooserCommand(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    if (!["Page.enable", "Page.setInterceptFileChooserDialog"].includes(method))
      throw new Error("Unexpected file chooser configuration command.")
    this.#mutations.assertCompleted()
    try {
      return await this.#mutations.run(
        () => this.#debug.sendCommand(method, params, sessionId),
        this.#mutationDeadline(sessionId),
      )
    } catch (cause) {
      if (cause instanceof BrowserControlError) throw cause
      throw new BrowserControlError(
        "browser_protocol_error",
        cause instanceof Error ? cause.message : String(cause),
        { cause },
      )
    }
  }

  async #documentScope(
    input: { fromUrl: string; frameReference?: string },
    signal: AbortSignal,
  ): Promise<BrowserDocumentScope> {
    return this.#read(signal, async (command) => {
      const frame = input.frameReference
          ? await this.#frameCatalog.resolve(input.frameReference, command)
          : undefined,
        document =
          frame?.frame.document ??
          documentIdentity(await command("Page.getFrameTree"))
      if (document.url !== input.fromUrl)
        throw new BrowserControlError(
          "browser_target_changed",
          "The observed document URL changed. Observe it again.",
        )
      return {
        document,
        ...(input.frameReference
          ? {
              frame: {
                reference: input.frameReference,
                ...(frame?.frame.sessionId
                  ? { sessionId: frame.frame.sessionId }
                  : {}),
              },
            }
          : {}),
        closed: this.#mutationLifetime(frame?.frame.sessionId),
      }
    })
  }

  async dialog(
    input: BrowserDialogRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    this.assertInputIdle()
    if (input.action === "dialog_disarm" || input.action === "dialog_inspect") {
      if (input.action === "dialog_disarm") {
        await this.#dialogs.disarm()
        return { armed: false }
      }
      return this.#dialogs.inspect()
    }
    if (!("fromUrl" in input))
      throw new Error("Missing dialog document binding.")
    const scope = await this.#documentScope(input, signal)
    if (input.action === "dialog_answer") {
      return this.#dialogs.answer(
        scope,
        input.response,
        (method, params, sessionId) =>
          this.#inputCommand(method, params ?? {}, signal, sessionId),
      )
    }
    let attempted = false
    try {
      await this.#dialogs.arm(
        scope,
        input.response,
        (method, params = {}, sessionId, confirmed) => {
          // A response must run while the triggering Input command awaits ACK.
          if (
            method !== "Page.enable" &&
            method !== "Page.handleJavaScriptDialog" &&
            method !== "Runtime.enable" &&
            method !== "Runtime.disable" &&
            method !== "Runtime.callFunctionOn" &&
            method !== "Runtime.releaseObjectGroup"
          )
            throw new Error("Unexpected JavaScript dialog command.")
          if (method === "Page.enable") signal.throwIfAborted()
          attempted = true
          return this.#mutations.run(
            () =>
              this.#debug
                .sendCommand(method, params, sessionId)
                .then((result) => {
                  confirmed?.(result)
                  return result
                }),
            this.#mutationDeadline(sessionId),
          )
        },
      )
      signal.throwIfAborted()
      await this.#verifyDocument(scope, signal)
      return this.#dialogs.inspect()
    } catch (cause) {
      if (!attempted) throw cause
      try {
        this.#mutations.assertCompleted()
        await this.#dialogs.disarm()
      } catch (cleanup) {
        throw new BrowserControlError(
          "browser_cleanup_failed",
          "JavaScript dialog configuration or response completion is unknown.",
          { cause: new AggregateError([cause, cleanup]) },
        )
      }
      throw cause
    }
  }

  async fileChooser(
    input: BrowserChooserRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    this.assertInputIdle()
    const configure: BrowserProtocolCommand = (method, params, sessionId) =>
      this.#chooserCommand(method, params, sessionId)
    if (input.action === "chooser_disarm") {
      try {
        const disabled = await this.#chooser.disarm(configure)
        return { armed: false, interceptionDisabled: disabled }
      } catch (cause) {
        throw new BrowserControlError(
          "browser_cleanup_failed",
          "File chooser interception did not confirm cleanup.",
          { cause },
        )
      }
    }
    if (input.action === "chooser_arm") {
      const scope = await this.#documentScope(input, signal)
      let attempted = false
      try {
        signal.throwIfAborted()
        await this.#chooser.arm(scope, (method, params, sessionId) => {
          signal.throwIfAborted()
          attempted = true
          return configure(method, params, sessionId)
        })
        await this.#verifyDocument(scope, signal)
        return {
          armed: true,
          fromUrl: scope.document.url,
          ...(input.frameReference
            ? { frameReference: input.frameReference }
            : {}),
        }
      } catch (cause) {
        if (attempted) {
          try {
            this.#mutations.assertCompleted()
            await this.#chooser.disarm(configure)
          } catch (cleanup) {
            throw new BrowserControlError(
              "browser_cleanup_failed",
              "File chooser configuration completion or cleanup is unknown.",
              { cause: new AggregateError([cause, cleanup]) },
            )
          }
        }
        throw cause
      }
    }
    return this.#read(signal, async () => {
      const { scope, backendNodeId } = this.#chooser.inspect()
      await this.#verifyDocument(scope, signal)
      if (backendNodeId === undefined)
        return { armed: true, opened: false, fromUrl: scope.document.url }
      const reference: BrowserControlReference = {
          editable: false,
          backendNodeId,
          document: scope.document,
          ...(scope.frame ? { frame: scope.frame } : {}),
        },
        group = `yakitori_${randomUUID()}`
      try {
        const objectId = await this.#resolveReference(reference, group, signal),
          reply = object(
            await this.#inputReadCommand(
              "Runtime.callFunctionOn",
              {
                objectId,
                returnByValue: true,
                functionDeclaration: inspectBrowserFiles.toString(),
                arguments: [{ value: false }],
              },
              signal,
              scope.frame?.sessionId,
            ),
          ),
          state = object(object(reply.result).value)
        if (
          state.ok !== true ||
          typeof state.multiple !== "boolean" ||
          typeof state.directory !== "boolean"
        )
          throw new BrowserControlError(
            "browser_input_unavailable",
            "The opened HTML file input is no longer available.",
          )
        await this.#verifyDocument(reference, signal)
        const token = this.#issueReference()
        this.#references.set(token, reference)
        return {
          armed: true,
          opened: true,
          ref: token,
          fromUrl: scope.document.url,
          multiple: state.multiple,
          directory: state.directory,
        }
      } finally {
        await this.#sessions.releaseObjects(
          group,
          (method, params, sessionId) =>
            this.#debug.sendCommand(method, params, sessionId),
          scope.frame?.sessionId,
        )
      }
    })
  }

  async #verifyDocument(
    reference: Pick<BrowserControlReference, "document" | "frame">,
    signal: AbortSignal,
  ) {
    const frame = reference.frame
      ? await this.#frameCatalog.resolve(
          reference.frame.reference,
          (method, params = {}, sessionId) => {
            if (method === "Page.getFrameTree" || method === "Page.enable")
              return this.#inputReadCommand(method, params, signal, sessionId)
            if (method === "Target.setAutoAttach")
              return this.#read(
                signal,
                (command) => command(method, params, sessionId),
                true,
              )
            throw new Error(`Unexpected frame catalog command ${method}`)
          },
        )
      : undefined
    const expected = reference.document
    const current =
      frame?.frame.document ??
      documentIdentity(
        await this.#inputReadCommand("Page.getFrameTree", {}, signal),
      )
    if (
      !sameDocument(current, expected) ||
      this.#contents.isDestroyed() ||
      this.#contents.getURL() !== (frame?.root.url ?? current.url) ||
      (frame !== undefined &&
        frame.frame.sessionId !== reference.frame?.sessionId)
    )
      throw new BrowserControlError(
        "browser_target_changed",
        "The observed document navigated. Observe it again.",
      )
    return frame
  }

  async #documentChange(
    reference: Pick<BrowserControlReference, "document" | "frame">,
    signal: AbortSignal,
  ): Promise<"navigated" | "stale" | undefined> {
    try {
      await this.#verifyDocument(reference, signal)
    } catch (cause) {
      if (cause instanceof BrowserControlError) {
        if (cause.code === "browser_target_changed")
          return this.#contents.isDestroyed() ? "stale" : "navigated"
        if (cause.code === "browser_frame_stale")
          return this.#frameCatalog.observedNavigation(reference.document)
            ? "navigated"
            : "stale"
      }
      throw cause
    }
  }

  async #interactionReceipt(
    action: BrowserObservedInteraction,
    address: Pick<BrowserControlReference, "document" | "frame">,
    signal: AbortSignal,
    objectId?: string,
    point?: { x: number; y: number },
  ) {
    const dialog = this.#dialogs.inspect()
    const compare = await this.#effects.begin(
      async (method, params = {}, sessionId) => {
        signal.throwIfAborted()
        if (this.closed || !this.#debug.isAttached()) return
        const send: BrowserProtocolCommand = (name, args, session) =>
          this.#debug.sendCommand(name, args, session)
        try {
          return sessionId === undefined
            ? await send(method, params)
            : await this.#sessions.readInSession(
                send,
                method,
                params,
                sessionId,
              )
        } catch (cause) {
          // Navigation, frame teardown and DevTools can retire a diagnostic world
          // between dispatch and its receipt. The owning action still checks its document.
          if (
            this.closed ||
            (cause instanceof BrowserControlError &&
              ["browser_frame_stale", "browser_unavailable"].includes(
                cause.code,
              )) ||
            (cause instanceof Error &&
              /(?:execution context was destroyed|cannot find context|cannot find object|could not find object|no frame with given id|session with given id not found|target (?:navigated|closed)|not attached)/i.test(
                cause.message,
              ))
          )
            return undefined
          throw cause
        }
      },
      {
        frameId: address.document.frameId,
        ...(address.frame?.sessionId
          ? { sessionId: address.frame.sessionId }
          : {}),
        ...(objectId ? { objectId } : {}),
        ...point,
      },
      action,
    )
    return async (): Promise<JsonObject> => {
      const after = this.#dialogs.inspect()
      const openedDialog =
        after.dialog !== undefined &&
        (dialog.dialog === undefined || after.state !== dialog.state)
      // Chromium acknowledges a wheel event before its compositor applies scroll offsets.
      if (action === "scroll") await delay(50, undefined, { signal })
      const receipt = openedDialog ? { effect: "changed" } : await compare()
      const change = await this.#documentChange(address, signal)
      return {
        documentChanged: change !== undefined,
        ...(action === "scroll" ? { scroll: { target: "unknown" } } : {}),
        ...(change === "navigated"
          ? { effect: change }
          : change
            ? {}
            : receipt),
      }
    }
  }

  async #resolveReference(
    reference: BrowserControlReference,
    group: string,
    signal: AbortSignal,
  ): Promise<string> {
    await this.#verifyDocument(reference, signal)
    const world = object(
      await this.#inputReadCommand(
        "Page.createIsolatedWorld",
        {
          frameId: reference.document.frameId,
          worldName: "yakitori-browser-input",
        },
        signal,
        reference.frame?.sessionId,
      ),
    )
    if (typeof world.executionContextId !== "number")
      throw new Error("Chromium returned no isolated input context.")
    const resolved = object(
      object(
        await this.#inputReadCommand(
          "DOM.resolveNode",
          {
            backendNodeId: reference.backendNodeId,
            executionContextId: world.executionContextId,
            objectGroup: group,
          },
          signal,
          reference.frame?.sessionId,
        ),
      ).object,
    )
    if (typeof resolved.objectId !== "string")
      throw new BrowserControlError(
        "browser_reference_stale",
        "The observed control no longer exists.",
      )
    return resolved.objectId
  }

  async #finishInput(
    group: string,
    failure: unknown,
    sessionId?: string,
    additionalSessions: Iterable<string | undefined> = [],
  ): Promise<void> {
    await this.#dialogs.settle()
    // Never send a key/button-up or detach while its down (or another owned
    // mutation) can still complete later. Cleanup remains retryable on late ack.
    this.#mutations.assertCompleted()
    // Release is independent of cancellation. A failed key-up is surfaced to
    // the shared input gate and remains retryable by finishTurn/closeSession.
    // The drag observer itself lives in this object group. Confirm its removal
    // before releasing the remote ticket needed by a later cleanup retry.
    if (this.#drag.active) await this.#releaseInput()
    const [inputCleanup, ...groupsCleanup] = await Promise.allSettled([
      this.#releaseInput().then(() =>
        this.#pointerFocus.cleanup(this.#contents.isDestroyed()),
      ),
      ...[...new Set([sessionId, ...additionalSessions])].map((id) =>
        this.closed
          ? undefined
          : this.#sessions.releaseObjects(
              group,
              (method, params, session) =>
                this.#debug.sendCommand(method, params, session),
              id,
            ),
      ),
    ])
    const groupFailures = groupsCleanup.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    )
    if (inputCleanup?.status === "rejected") {
      const causes = [
        inputCleanup.reason,
        ...(failure === undefined ? [] : [failure]),
        ...groupFailures,
      ]
      throw new BrowserControlError(
        "browser_cleanup_failed",
        "Held-input cleanup could not be confirmed. Close this browser target before resuming input.",
        {
          cause: new AggregateError(
            causes,
            "Browser operation and cleanup failed.",
          ),
        },
      )
    }
    // Remote object groups disappear with their protocol session. This does
    // not prove input release; the held-input failure above still wins.
    if (groupFailures.length && !this.closed) {
      if (failure !== undefined)
        throw new AggregateError(
          [failure, ...groupFailures],
          "Browser operation and object cleanup failed.",
        )
      if (groupFailures.length === 1) throw groupFailures[0]
      throw new AggregateError(groupFailures, "Browser object cleanup failed.")
    }
    if (failure !== undefined) throw failure
  }

  async inputText(
    input: BrowserTextInputRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    const reference = this.#consumeReference(input.reference, "text")
    const group = `yakitori_${randomUUID()}`
    let dispatched = false,
      result: JsonObject | undefined,
      failure: unknown
    const command = (method: string, params: Record<string, unknown> = {}) =>
      this.#inputCommand(method, params, signal, reference.frame?.sessionId)
    const verifyDocument = () => this.#verifyDocument(reference, signal)
    try {
      const objectId = await this.#resolveReference(reference, group, signal)
      await command("DOM.focus", { backendNodeId: reference.backendNodeId })
      // This fixed function runs in an isolated world, with no page-controlled
      // prototype methods or caller-supplied code. It verifies the exact node,
      // including focus redirection and the current text selection.
      const read = async (requireFocus: boolean, selectAll = false) => {
        const params = {
          objectId,
          returnByValue: true,
          arguments: [{ value: requireFocus }, { value: selectAll }],
          functionDeclaration: readBrowserTextControl.toString(),
        }
        const response = object(
          await (selectAll
            ? command("Runtime.callFunctionOn", params)
            : this.#inputReadCommand(
                "Runtime.callFunctionOn",
                params,
                signal,
                reference.frame?.sessionId,
              )),
        )
        const value = object(object(response.result).value)
        if (
          value.ok !== true ||
          typeof value.value !== "string" ||
          typeof value.start !== "number" ||
          typeof value.end !== "number"
        )
          throw new BrowserControlError(
            "browser_input_unavailable",
            "The exact text control is unavailable, read-only or no longer focused.",
          )
        return {
          value: value.value,
          start: value.start,
          end: value.end,
          setter: value.setter === true,
        }
      }
      const before = await read(true, input.action === "fill")
      const expected =
        before.value.slice(0, before.start) +
        input.text +
        before.value.slice(before.end)
      await verifyDocument()
      signal.throwIfAborted()
      dispatched = true
      if (before.setter) {
        const response = object(
          await command("Runtime.callFunctionOn", {
            objectId,
            returnByValue: true,
            arguments: [{ value: expected }],
            functionDeclaration: setBrowserInputValue.toString(),
          }),
        )
        if (object(object(response.result).value).applied !== true) {
          dispatched = false
          throw new BrowserControlError(
            "browser_input_unavailable",
            "The input rejected the value for its field type; no text was sent.",
          )
        }
      } else if (input.action === "fill" && input.text === "") {
        if (this.closed)
          throw new BrowserControlError(
            "browser_unavailable",
            "The owned debugger disconnected.",
          )
        this.#heldInputs.push({
          method: "Input.dispatchKeyEvent",
          params: {
            type: "keyUp",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
          },
        })
        await this.#inputCommand(
          "Input.dispatchKeyEvent",
          {
            type: "rawKeyDown",
            key: "Backspace",
            code: "Backspace",
            windowsVirtualKeyCode: 8,
          },
          signal,
        )
        await this.#releaseInput()
      } else
        await this.#inputCommand(
          "Input.insertText",
          { text: input.text },
          signal,
        )
      await verifyDocument()
      const after = await read(false)
      if (after.value !== expected)
        throw new BrowserControlError(
          "browser_input_unconfirmed",
          "Text was dispatched but the exact control did not confirm the expected value. Do not replay it automatically.",
        )
      result = {
        delivered: true,
        textVerified: true,
        effect: before.value === after.value ? "none" : "changed",
        bytes: Buffer.byteLength(input.text),
        valueLength: after.value.length,
      }
    } catch (cause) {
      if (dispatched && cause instanceof BrowserControlError)
        failure = new BrowserControlError(
          "browser_input_unconfirmed",
          "Text dispatch was attempted but its receipt could not be confirmed. Observe again; do not replay automatically. " +
            cause.message,
        )
      else failure = cause
    }
    await this.#finishInput(group, failure, reference.frame?.sessionId)
    if (!result) throw new Error("Browser input produced no result.")
    return result
  }

  async uploadFiles(
    input: BrowserUploadRequest | BrowserDirectoryUploadRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    const reference = this.#consumeReference(input.reference, "element"),
      group = `yakitori_${randomUUID()}`
    this.#chooser.selected(reference)
    const command = (method: string, params: Record<string, unknown> = {}) =>
      this.#inputCommand(method, params, signal, reference.frame?.sessionId)
    let attempted = false,
      result: JsonObject | undefined,
      failure: unknown
    try {
      if (reference.document.url !== input.fromUrl)
        throw new BrowserControlError(
          "browser_target_changed",
          "The selected document URL does not match the upload approval. Observe again.",
        )
      const objectId = await this.#resolveReference(reference, group, signal)
      const inspect = async (readFiles: boolean) => {
        const reply = object(
          await this.#inputReadCommand(
            "Runtime.callFunctionOn",
            {
              objectId,
              returnByValue: true,
              functionDeclaration: inspectBrowserFiles.toString(),
              arguments: [{ value: readFiles }],
            },
            signal,
            reference.frame?.sessionId,
          ),
        )
        const state = object(object(reply.result).value)
        if (state.ok !== true)
          throw new BrowserControlError(
            "browser_input_unavailable",
            typeof state.reason === "string"
              ? state.reason
              : "The exact file input is unavailable.",
          )
        return state
      }
      const before = await inspect(false)
      if (
        typeof before.multiple !== "boolean" ||
        typeof before.directory !== "boolean"
      )
        throw new Error("Chromium returned invalid file input capabilities.")
      if (input.action === "upload_directory" && before.directory !== true)
        throw new BrowserControlError(
          "browser_input_unavailable",
          "This file input does not accept a directory.",
        )
      if (
        input.action === "upload" &&
        input.files.length > 1 &&
        before.multiple !== true
      )
        throw new BrowserControlError(
          "browser_input_unavailable",
          "This file input does not accept multiple files.",
        )
      if (
        input.action === "upload" &&
        input.files.length &&
        before.directory === true
      )
        throw new BrowserControlError(
          "browser_input_unavailable",
          "This input requires a directory workflow, not individual file paths.",
        )
      if (input.action === "upload_directory")
        await this.#viewReady(
          AbortSignal.any([
            signal,
            this.#mutationLifetime(reference.frame?.sessionId),
          ]),
        )
      await this.#verifyDocument(reference, signal)
      attempted = true
      if (input.action === "upload_directory") {
        signal.throwIfAborted()
        const sessionId = reference.frame?.sessionId
        const applied = await this.#mutations.run(
          () =>
            setBrowserDirectory(
              (method, params) =>
                this.#debug.sendCommand(method, params, sessionId),
              objectId,
              reference.backendNodeId,
              input.directory,
              group,
            ),
          this.#mutationDeadline(sessionId),
          "effect",
        )
        if (applied === false) {
          attempted = false
          throw new BrowserControlError(
            "browser_input_unavailable",
            "The exact directory input changed before selection.",
          )
        }
      } else if (input.files.length)
        await command("DOM.setFileInputFiles", {
          backendNodeId: reference.backendNodeId,
          files: input.files.map((file) => file.path),
        })
      else {
        // Electron 43's CDP files:[] acknowledges without clearing. This is
        // an explicit clear operation, never a retry after uncertain upload.
        const reply = object(
          await command("Runtime.callFunctionOn", {
            objectId,
            returnByValue: true,
            functionDeclaration: clearBrowserFiles.toString(),
          }),
        )
        const cleared = object(object(reply.result).value)
        if (cleared.applied === false) attempted = false
        if (cleared.ok !== true)
          throw new BrowserControlError(
            attempted
              ? "browser_input_unconfirmed"
              : "browser_input_unavailable",
            "The exact file input did not confirm clearing.",
          )
      }
      await this.#verifyDocument(reference, signal)
      const after = await inspect(true)
      if (!Array.isArray(after.files))
        throw new Error("Chromium returned invalid file metadata.")
      const files = after.files.map((value) => {
        const file = object(value)
        if (
          typeof file.name !== "string" ||
          typeof file.size !== "number" ||
          typeof file.lastModified !== "number" ||
          typeof file.relativePath !== "string"
        )
          throw new Error("Chromium returned invalid file metadata fields.")
        return {
          name: file.name,
          size: file.size,
          lastModified: file.lastModified,
          relativePath: file.relativePath,
        }
      })
      const directoryFiles =
        input.action === "upload_directory"
          ? new Map(input.files.map((file) => [file.relativePath, file]))
          : undefined
      if (
        files.length !== input.files.length ||
        (directoryFiles !== undefined &&
          new Set(files.map((file) => file.relativePath)).size !==
            files.length) ||
        files.some((file, index) => {
          const expected = directoryFiles
            ? directoryFiles.get(file.relativePath)
            : input.files[index]
          return (
            !expected ||
            file.name !== expected.name ||
            file.size !== expected.size ||
            file.lastModified !== expected.lastModified ||
            (!directoryFiles && file.relativePath !== "")
          )
        })
      )
        throw new BrowserControlError(
          "browser_input_unconfirmed",
          "The file input did not confirm the selected file metadata. Observe again; do not replay automatically.",
        )
      result = {
        delivered: true,
        action: input.action,
        filesVerified: true,
        files:
          input.action === "upload_directory"
            ? files
            : files.map(({ name, size, lastModified }) => ({
                name,
                size,
                lastModified,
              })),
        cleared: input.action === "upload" && input.files.length === 0,
        events:
          input.action === "upload_directory" || input.files.length
            ? "chromium"
            : "synthetic",
      }
    } catch (cause) {
      failure =
        attempted && cause instanceof BrowserControlError
          ? new BrowserControlError(
              "browser_input_unconfirmed",
              "File selection was attempted but its receipt could not be confirmed. Observe again; do not replay automatically. " +
                cause.message,
            )
          : cause
    }
    await this.#finishInput(group, failure, reference.frame?.sessionId)
    if (!result) throw new Error("Browser file selection produced no result.")
    return result
  }

  async selectOptions(
    input: BrowserSelectRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    const reference = this.#consumeReference(input.reference, "element"),
      group = `yakitori_${randomUUID()}`
    const command = (method: string, params: Record<string, unknown> = {}) =>
      this.#inputCommand(method, params, signal, reference.frame?.sessionId)
    let attempted = false,
      result: JsonObject | undefined,
      failure: unknown
    try {
      const objectId = await this.#resolveReference(reference, group, signal)
      await command("DOM.focus", { backendNodeId: reference.backendNodeId })
      await this.#verifyDocument(reference, signal)
      attempted = true
      const reply = object(
        await command("Runtime.callFunctionOn", {
          objectId,
          returnByValue: true,
          functionDeclaration: selectBrowserOptions.toString(),
          arguments: [{ value: input.options }],
        }),
      )
      const selection = object(object(reply.result).value)
      if (selection.applied === false) attempted = false
      if (selection.ok !== true)
        throw new BrowserControlError(
          attempted ? "browser_input_unconfirmed" : "browser_input_unavailable",
          typeof selection.reason === "string"
            ? selection.reason
            : "The select did not confirm the requested options.",
        )
      if (
        typeof selection.changed !== "boolean" ||
        !Array.isArray(selection.values) ||
        !selection.values.every((value) => typeof value === "string") ||
        !Array.isArray(selection.indices) ||
        selection.indices.length !== selection.values.length ||
        !selection.indices.every(
          (index) => Number.isSafeInteger(index) && index >= 0,
        )
      )
        throw new Error("Chromium returned invalid selected values.")
      await this.#verifyDocument(reference, signal)
      const confirmed = object(
        await this.#inputReadCommand(
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: verifyBrowserSelection.toString(),
            arguments: [
              { value: selection.values },
              { value: selection.indices },
            ],
          },
          signal,
          reference.frame?.sessionId,
        ),
      )
      if (object(confirmed.result).value !== true)
        throw new BrowserControlError(
          "browser_input_unconfirmed",
          "The select changed after its events. Observe again; do not replay automatically.",
        )
      result = {
        delivered: true,
        action: "select",
        selectionVerified: true,
        effect: selection.changed === true ? "changed" : "none",
        values: selection.values,
        events: "synthetic",
      }
    } catch (cause) {
      failure =
        attempted && cause instanceof BrowserControlError
          ? new BrowserControlError(
              "browser_input_unconfirmed",
              "Selection was attempted but its receipt could not be confirmed. Observe again; do not replay automatically. " +
                cause.message,
            )
          : cause
    }
    await this.#finishInput(group, failure, reference.frame?.sessionId)
    if (!result) throw new Error("Browser selection produced no result.")
    return result
  }

  async pressKey(
    input: BrowserKeyRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    const reference = this.#consumeReference(input.reference, "element"),
      group = `yakitori_${randomUUID()}`
    const command = (method: string, params: Record<string, unknown> = {}) =>
      this.#inputCommand(method, params, signal, reference.frame?.sessionId)
    const modifiers = input.modifiers ?? []
    let dispatched = false,
      result: JsonObject | undefined,
      failure: unknown,
      flags = 0
    try {
      const objectId = await this.#resolveReference(reference, group, signal)
      await command("DOM.focus", { backendNodeId: reference.backendNodeId })
      const receipt = await this.#interactionReceipt(
        "press",
        reference,
        signal,
        objectId,
      )
      const ensureFocused = async () => {
        await this.#verifyDocument(reference, signal)
        const response = object(
          await this.#inputReadCommand(
            "Runtime.callFunctionOn",
            {
              objectId,
              returnByValue: true,
              functionDeclaration: `function() { return this instanceof Element && this.isConnected && this.ownerDocument === document && this.getRootNode().activeElement === this && !Element.prototype.matches.call(this, ':disabled'); }`,
            },
            signal,
            reference.frame?.sessionId,
          ),
        )
        if (object(response.result).value !== true)
          throw new BrowserControlError(
            "browser_input_unavailable",
            "The exact keyboard target is unavailable or no longer focused.",
          )
      }
      for (const key of [...modifiers, input.key]) {
        await ensureFocused()
        const modifierIndex = ["Alt", "Control", "Meta", "Shift"].indexOf(key)
        const previousFlags = flags
        if (modifierIndex >= 0) flags |= 1 << modifierIndex
        const stroke = browserKeyStroke(key, modifiers)
        signal.throwIfAborted()
        if (this.closed)
          throw new BrowserControlError(
            "browser_unavailable",
            "The owned debugger disconnected.",
          )
        // Register each release before dispatch; unwind key then modifiers in
        // reverse order, independently of cancellation or changed focus.
        this.#heldInputs.push({
          method: "Input.dispatchKeyEvent",
          params: {
            type: "keyUp",
            key: stroke.key,
            code: stroke.code,
            windowsVirtualKeyCode: stroke.windowsVirtualKeyCode,
            ...(stroke.location ? { location: stroke.location } : {}),
            modifiers: previousFlags,
          },
        })
        dispatched = true
        const editingCommand =
          key === input.key &&
          modifiers.includes("Meta") &&
          !modifiers.includes("Alt") &&
          !modifiers.includes("Control")
            ? key.toLowerCase() === "a" && !modifiers.includes("Shift")
              ? "selectAll"
              : key.toLowerCase() === "z"
                ? modifiers.includes("Shift")
                  ? "redo"
                  : "undo"
                : undefined
            : undefined
        await this.#inputCommand(
          "Input.dispatchKeyEvent",
          {
            type: stroke.text ? "keyDown" : "rawKeyDown",
            ...stroke,
            modifiers: flags,
            ...(editingCommand ? { commands: [editingCommand] } : {}),
          },
          signal,
        )
      }
      await this.#releaseInput()
      result = {
        delivered: true,
        action: "press",
        key: input.key,
        modifiers,
        ...(await receipt()),
      }
    } catch (cause) {
      failure =
        dispatched && cause instanceof BrowserControlError
          ? new BrowserControlError(
              "browser_input_unconfirmed",
              "Keyboard dispatch was attempted but its receipt could not be confirmed. Observe again; do not replay automatically. " +
                cause.message,
            )
          : cause
    }
    await this.#finishInput(group, failure, reference.frame?.sessionId)
    if (!result) throw new Error("Browser keyboard input produced no result.")
    return result
  }

  async #pointerTarget(
    reference: BrowserControlReference,
    objectId: string,
    group: string,
    signal: AbortSignal,
  ): Promise<BrowserPointerTarget> {
    const selected = reference.frame
      ? await this.#verifyDocument(reference, signal)
      : undefined
    if (reference.frame && !selected)
      throw new Error("Missing pointer frame binding.")
    return new BrowserPointerTarget({
      objectId,
      sessionId: reference.frame?.sessionId,
      path: selected?.path,
      group,
      read: (method, params = {}, sessionId) =>
        this.#inputReadCommand(method, params, signal, sessionId),
      command: (method, params = {}, sessionId) =>
        this.#inputCommand(method, params, signal, sessionId),
      flush: () =>
        this.#read(
          signal,
          async () => {
            // Hidden views need a current compositor frame to route input to OOPIFs.
            try {
              await this.#contents.capturePage(
                { x: 0, y: 0, width: 1, height: 1 },
                { stayHidden: true, stayAwake: true },
              )
            } catch (cause) {
              throw new BrowserControlError(
                "browser_input_unavailable",
                "The page could not produce current compositor hit-test data. Observe again before clicking. " +
                  (cause instanceof Error ? cause.message : String(cause)),
              )
            }
          },
          true,
        ),
    })
  }

  async drag(
    input: BrowserDragRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    this.assertInputIdle()
    if (input.action === "drag_prepare") {
      const reference = this.#consumeReference(input.reference, "element")
      await this.#verifyDocument(reference, signal)
      const id = `browser_drag_${randomUUID()}`
      this.#preparedDrag = { id, reference }
      return { dragId: id, prepared: true, document: reference.document }
    }
    const prepared = this.#preparedDrag
    if (!prepared || prepared.id !== input.dragId)
      throw new BrowserControlError(
        "browser_reference_stale",
        "Prepare a drag source in this exact target and owning turn first.",
      )
    this.#preparedDrag = undefined
    if (input.action === "drag_cancel")
      return { cancelled: true, dragId: input.dragId }
    const source = prepared.reference,
      destination = this.#consumeReference(input.reference, "element"),
      group = `yakitori_${randomUUID()}`
    let from: BrowserPointerTarget | undefined,
      to: BrowserPointerTarget | undefined,
      dispatched = false,
      result: JsonObject | undefined,
      failure: unknown
    const verify = async () => {
      for (const [reference, pointer] of [
        [source, from],
        [destination, to],
      ] as const) {
        const selected = await this.#verifyDocument(reference, signal)
        if (selected) pointer?.verifyPath(selected.path)
      }
    }
    try {
      await this.#viewReady(signal)
      const objectId = await this.#resolveReference(source, group, signal),
        destinationId = await this.#resolveReference(destination, group, signal)
      const receipt = await this.#interactionReceipt(
        "drag_drop",
        destination,
        signal,
        destinationId,
      )
      await verify()
      from = await this.#pointerTarget(source, objectId, group, signal)
      to = await this.#pointerTarget(destination, destinationId, group, signal)
      await to.prepareFrames()
      await from.prepareFrames()
      await to.scrollIntoView()
      const point = await from.scrollIntoView()
      const viewport = object(
        object(
          await this.#inputReadCommand("Page.getLayoutMetrics", {}, signal),
        ).cssVisualViewport,
      )
      if (
        typeof viewport.clientWidth !== "number" ||
        typeof viewport.clientHeight !== "number" ||
        !Number.isFinite(viewport.clientWidth) ||
        !Number.isFinite(viewport.clientHeight)
      )
        throw new Error("Chromium returned an invalid drag viewport.")
      const startPoint = { ...point }
      startPoint.x =
        point.x < viewport.clientWidth / 2
          ? Math.min(point.x + 20, viewport.clientWidth - 0.5)
          : Math.max(point.x - 20, 0.5)
      if (Math.abs(startPoint.x - point.x) < 10)
        startPoint.y =
          point.y < viewport.clientHeight / 2
            ? Math.min(point.y + 20, viewport.clientHeight - 0.5)
            : Math.max(point.y - 20, 0.5)
      if (Math.hypot(startPoint.x - point.x, startPoint.y - point.y) < 10)
        throw new BrowserControlError(
          "browser_input_unavailable",
          "The viewport has insufficient room to establish a browser drag. Enlarge this browser view before dragging.",
        )
      await verify()
      await this.#inputCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", ...point, buttons: 0 },
        signal,
      )
      await from.flushLayout()
      await from.verifyPoint(point)
      await verify()
      await this.#drag.arm(
        { ...source, closed: this.#mutationLifetime(source.frame?.sessionId) },
        objectId,
        group,
        (method, params = {}, sessionId, confirmed) => {
          if (this.closed)
            throw new BrowserControlError(
              "browser_cleanup_failed",
              "The drag completion channel disconnected.",
            )
          return this.#mutations.run(
            () =>
              this.#debug
                .sendCommand(method, params, sessionId)
                .then((result) => {
                  confirmed?.(result)
                  return result
                }),
            this.#mutationDeadline(sessionId),
          )
        },
      )
      await verify()
      signal.throwIfAborted()
      const release = {
        method: "Input.dispatchMouseEvent" as const,
        params: {
          type: "mouseReleased",
          ...point,
          button: "left",
          buttons: 0,
          clickCount: 1,
        },
      }
      this.#heldInputs.push(release)
      dispatched = true
      await this.#inputCommand(
        "Input.dispatchMouseEvent",
        {
          type: "mousePressed",
          ...point,
          button: "left",
          buttons: 1,
          clickCount: 1,
        },
        signal,
      )
      await verify()
      // Establish the drag while its source is still under the down point.
      // Scrolling a narrow viewport to the destination first changes that hit
      // target and can prevent Chromium from starting the native drag at all.
      release.params.x = startPoint.x
      release.params.y = startPoint.y
      await this.#inputCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", ...startPoint, button: "left", buttons: 1 },
        signal,
      )
      const nativeStarted = await this.#drag.start(signal)
      await verify()
      const destinationPoint = await to.scrollIntoView()
      await verify()
      await to.verifyPoint(destinationPoint)
      await verify()
      // Release belongs at the latest intentional drag position, including
      // cancellation after the move's unknown acknowledgement.
      release.params.x = destinationPoint.x
      release.params.y = destinationPoint.y
      if (!nativeStarted)
        await this.#inputCommand(
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            ...destinationPoint,
            button: "left",
            buttons: 1,
          },
          signal,
        )
      await verify()
      await to.flushLayout()
      await to.verifyPoint(destinationPoint)
      await verify()
      const native = await this.#drag.transfer(
        destinationPoint,
        signal,
        async () => {
          await verify()
          if (!to) throw new Error("Missing drag destination.")
          await to.verifyPoint(destinationPoint)
          await verify()
        },
      )
      await this.#releaseInput()
      result = {
        dragId: input.dragId,
        delivered: true,
        native,
        point: destinationPoint,
        ...(await receipt()),
      }
    } catch (cause) {
      failure =
        dispatched && cause instanceof BrowserControlError
          ? new BrowserControlError(
              "browser_input_unconfirmed",
              "Drag dispatch was attempted but its receipt could not be confirmed. Observe again; do not replay automatically. " +
                cause.message,
            )
          : cause
    }
    await this.#finishInput(group, failure, source.frame?.sessionId, [
      destination.frame?.sessionId,
      ...(from?.sessions ?? []),
      ...(to?.sessions ?? []),
    ])
    if (!result) throw new Error("Browser drag produced no result.")
    return result
  }

  async inputPointer(
    input: BrowserPointerRequest,
    signal: AbortSignal,
  ): Promise<JsonObject> {
    signal.throwIfAborted()
    this.assertInputIdle()
    const reference = input.reference
      ? this.#consumeReference(input.reference, "element")
      : undefined
    const address = reference ?? this.#mainObservation
    const viewport = reference ? undefined : this.#mainObservation?.viewport
    if (!address)
      throw new BrowserControlError(
        "browser_reference_stale",
        "Take a snapshot or viewport screenshot before using coordinates or scrolling.",
      )
    const group = `yakitori_${randomUUID()}`
    let pointer: BrowserPointerTarget | undefined
    const verifyDocument = async () => {
      const frame = await this.#verifyDocument(address, signal)
      if (frame) pointer?.verifyPath(frame.path)
    }
    let dispatched = false,
      result: JsonObject | undefined,
      failure: unknown
    try {
      const scrollIntoView = input.action !== "scroll"
      if (!reference && input.action === "scroll") {
        await verifyDocument()
        const world = object(
          await this.#inputReadCommand(
            "Page.createIsolatedWorld",
            {
              frameId: address.document.frameId,
              worldName: "yakitori-browser-input",
            },
            signal,
          ),
        )
        if (typeof world.executionContextId !== "number")
          throw new Error("Missing viewport input world.")
        await verifyDocument()
        dispatched = true
        const scroll = object(
          await this.#inputCommand(
            "Runtime.evaluate",
            {
              contextId: world.executionContextId,
              returnByValue: true,
              expression: `(() => {
                const sample = (${sampleBrowserScroll.toString()});
                const before = sample();
                window.scrollBy({left:${input.deltaX},top:${input.deltaY},behavior:'instant'});
                return {before, after:sample()};
              })()`,
            },
            signal,
          ),
        )
        const change = await this.#documentChange(address, signal)
        const { before, after } = object(object(scroll.result).value)
        result = {
          delivered: true,
          action: "scroll",
          route: "viewport",
          documentChanged: change !== undefined,
          ...(change
            ? {
                scroll: { target: "unknown" },
                ...(change === "navigated" ? { effect: change } : {}),
              }
            : browserScrollReceipt(before, after)),
        }
      } else {
        let objectId: string | undefined
        if (reference) {
          objectId = await this.#resolveReference(reference, group, signal)
          pointer = await this.#pointerTarget(
            reference,
            objectId,
            group,
            signal,
          )
          await pointer.prepareFrames(scrollIntoView)
          if (reference.frame) await verifyDocument()
        }
        const viewportPoint = async (point?: { x: number; y: number }) => {
          const metrics = object(
            await this.#inputReadCommand("Page.getLayoutMetrics", {}, signal),
          )
          const current = object(metrics.cssVisualViewport)
          if (viewport)
            checkViewport(viewport, current, this.#contents.getZoomFactor())
          const { clientWidth, clientHeight } = current
          if (
            typeof clientWidth !== "number" ||
            typeof clientHeight !== "number" ||
            clientWidth <= 0 ||
            clientHeight <= 0
          )
            throw new BrowserControlError(
              "browser_input_unavailable",
              "The tab has no positive viewport dimensions.",
            )
          const next = point ?? { x: clientWidth / 2, y: clientHeight / 2 }
          if (
            next.x < 0 ||
            next.y < 0 ||
            next.x >= clientWidth ||
            next.y >= clientHeight
          )
            throw new BrowserControlError(
              "browser_input_unavailable",
              "The pointer coordinates are outside the current browser viewport.",
            )
          return next
        }
        const requested =
          input.x !== undefined && input.y !== undefined
            ? { x: input.x, y: input.y }
            : undefined
        const receipt = await this.#interactionReceipt(
          input.action,
          address,
          signal,
          objectId,
          requested,
        )
        await verifyDocument()
        const point = pointer
          ? await pointer.scrollIntoView(scrollIntoView)
          : await viewportPoint(requested)
        const verifyPoint = () =>
          pointer ? pointer.verifyPoint(point) : viewportPoint(point)
        dispatched = input.action === "hover"
        if (input.action === "click")
          await this.#pointerFocus.enable((enabled, confirmed) => {
            if (this.closed)
              throw new BrowserControlError(
                "browser_cleanup_failed",
                "The page focus completion channel disconnected.",
              )
            return this.#mutations.run(
              () =>
                this.#debug
                  .sendCommand("Emulation.setFocusEmulationEnabled", {
                    enabled,
                  })
                  .then((result) => {
                    confirmed?.()
                    return result
                  }),
              this.#mutationDeadline(),
            )
          })
        await this.#inputCommand(
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            ...point,
            buttons: 0,
          },
          signal,
        )
        await verifyDocument()
        await pointer?.flushLayout()
        await verifyPoint()
        await verifyDocument()
        signal.throwIfAborted()
        if (this.closed)
          throw new BrowserControlError(
            "browser_unavailable",
            "The owned debugger disconnected.",
          )
        if (input.action === "click") {
          const button = input.button ?? "left"
          for (
            let clickCount = 1;
            clickCount <= (input.clickCount ?? 1);
            clickCount++
          ) {
            // A double click is two intentional press/release pairs. A failed
            // pair stops the sequence; cleanup never replays a press.
            await verifyDocument()
            await verifyPoint()
            signal.throwIfAborted()
            if (this.closed)
              throw new BrowserControlError(
                "browser_unavailable",
                "The owned debugger disconnected.",
              )
            this.#heldInputs.push({
              method: "Input.dispatchMouseEvent",
              params: {
                type: "mouseReleased",
                ...point,
                button,
                buttons: 0,
                clickCount,
              },
            })
            dispatched = true
            await this.#inputCommand(
              "Input.dispatchMouseEvent",
              {
                type: "mousePressed",
                ...point,
                button,
                buttons: button === "left" ? 1 : button === "right" ? 2 : 4,
                clickCount,
              },
              signal,
            )
            await this.#releaseInput()
          }
        } else if (input.action === "scroll") {
          dispatched = true
          await this.#inputCommand(
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              ...point,
              buttons: 0,
              deltaX: input.deltaX,
              deltaY: input.deltaY,
            },
            signal,
          )
        }
        result = {
          delivered: true,
          action: input.action,
          point,
          ...(await receipt()),
        }
      }
    } catch (cause) {
      failure =
        dispatched && cause instanceof BrowserControlError
          ? new BrowserControlError(
              "browser_input_unconfirmed",
              "Pointer dispatch was attempted but its receipt could not be confirmed. Observe again; do not replay automatically. " +
                cause.message,
            )
          : cause
    }
    await this.#finishInput(
      group,
      failure,
      reference?.frame?.sessionId,
      pointer?.sessions,
    )
    if (!result) throw new Error("Browser pointer input produced no result.")
    return result
  }
}
