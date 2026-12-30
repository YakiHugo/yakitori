import { expect, it } from "vitest"
import {
  browserTabMentionText,
  sessionMentionText,
} from "../../src/gui/components/prompt-document.ts"
import { formatPromptMentionContext } from "../../src/shared/prompt-mentions.ts"

it("deduplicates referenced sessions and excludes ordinary files from model context", () => {
  const sideChat = sessionMentionText({
    kind: "side_chat",
    sessionId: "sess_side_1",
    title: "排查缓存失效 [v2]",
  })
  const conversation = sessionMentionText({
    kind: "session",
    sessionId: "sess_main_2",
    title: "ACP 协议对齐",
  })
  const browserTab = browserTabMentionText({
    kind: "browser_tab",
    tabId: "workspace_tab_1",
    title: "ACP Spec",
    url: "https://agentclientprotocol.com/spec?v=1",
  })
  const text = `结合 ${sideChat} 与 ${conversation}，再看 ${browserTab} 和 [@app.tsx](src/gui/app.tsx)`
  const context = formatPromptMentionContext(`${text} ${sideChat}`)
  expect(context).toContain("[Referenced side chat]")
  expect(context).toContain('"sess_side_1"')
  expect(context).toContain("sideChatCursor")
  expect(context).toContain("[Referenced conversation]")
  expect(context).toContain('"sess_main_2"')
  expect(context).toContain("[Referenced browser tab]")
  expect(context).toContain("https://agentclientprotocol.com/spec?v=1")
  expect(context).not.toContain("src/gui/app.tsx")
  expect(context?.match(/\[Referenced side chat\]/g)).toHaveLength(1)
  expect(
    formatPromptMentionContext("Look at [@app.tsx](src/gui/app.tsx)"),
  ).toBeUndefined()
})
