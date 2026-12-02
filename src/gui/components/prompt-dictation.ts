import { closeHistory } from "prosemirror-history"
import { Fragment, Slice } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view"

import type { DictationInsertion } from "../hooks/use-dictation.ts"

export function editPromptDictation(
  view: EditorView,
  publish: (provisional: boolean) => void,
): DictationInsertion {
  const { doc, schema } = view.state
  // Chromium can deliver the shortcut before ProseMirror receives the
  // selectionchange from the preceding arrow key.
  const dom = view.hasFocus() ? window.getSelection() : null
  const selection =
    dom?.focusNode &&
    dom.anchorNode &&
    view.dom.contains(dom.focusNode) &&
    view.dom.contains(dom.anchorNode)
      ? TextSelection.between(
          doc.resolve(view.posAtDOM(dom.anchorNode, dom.anchorOffset)),
          doc.resolve(view.posAtDOM(dom.focusNode, dom.focusOffset)),
        )
      : view.state.selection
  const original = view.state.apply(view.state.tr.setSelection(selection))
  const caret = TextSelection.near(selection.$head).head
  const contextualStrings = new Set<string>()
  doc.descendants((node) => {
    if (node.type.name === "skill" || node.type.name === "file")
      contextualStrings.add(node.attrs.name)
  })

  let state = original
  let finalText = ""
  let written = ""
  function write(text: string, provisional: boolean, tail = "") {
    // Native results are cumulative. Build each revision as one insertion
    // against the original state so even a long dictation has a single Undo.
    const changed = written !== text
    if (changed) {
      state = original
      if (text) {
        const paragraphs = text
          .split("\n")
          .map((line) =>
            schema.node(
              "paragraph",
              null,
              line ? schema.text(line) : undefined,
            ),
          )
        const insertion = closeHistory(original.tr)
          .setSelection(TextSelection.create(doc, caret))
          .replaceSelection(new Slice(Fragment.fromArray(paragraphs), 1, 1))
        state = original.apply(insertion)
        // Keep the next typed character separate from the dictated insertion.
        state = state.apply(closeHistory(state.tr))
      }
    }
    const end = state.selection.head
    // Each newline spans the closing and opening tokens of two paragraphs.
    const decorations = tail
      ? DecorationSet.create(state.doc, [
          Decoration.inline(
            end - tail.length - (tail.split("\n").length - 1),
            end,
            { class: "text-muted-foreground" },
          ),
        ])
      : DecorationSet.empty
    view.setProps({ state, decorations: () => decorations })
    written = text
    if (changed && view.hasFocus())
      view.dispatch(view.state.tr.scrollIntoView())
    if (changed || (!provisional && text)) publish(provisional)
  }

  return {
    contextualStrings: [...contextualStrings],
    update(final: string, volatile: string) {
      finalText = final.replace(/\r\n?/g, "\n")
      const tail = volatile.replace(/\r\n?/g, "\n")
      write(finalText + tail, true, tail)
    },
    finish(outcome) {
      if (outcome === "detach") {
        // The editor or draft owner is changing. Never publish to its successor.
        view.setProps({ decorations: () => DecorationSet.empty })
      } else if (outcome === "discard") write("", true)
      else write(finalText, finalText.length === 0)
    },
  }
}
