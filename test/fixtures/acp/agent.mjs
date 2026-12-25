import { createHash } from "node:crypto"
import {
  existsSync,
  realpathSync,
  unwatchFile,
  watchFile,
  writeFileSync,
} from "node:fs"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { pngImageBase64 } from "../images.ts"

const mode = process.argv[2] ?? "resume"
const permissionFixture = mode === "agy-permissions"
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
const reply = (id, result) => send({ id, result })
const update = (sessionId, update) =>
  send({ method: "session/update", params: { sessionId, update } })
const text = (sessionId, value) =>
  update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: value },
  })
const outputMedia = (sessionId) => {
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "draw_fixture",
    title: "Draw fixture",
    status: "completed",
    content: [
      {
        type: "content",
        content: { type: "image", data: pngImageBase64, mimeType: "image/png" },
      },
    ],
  })
  for (const content of [
    { type: "text", text: "The ACP resource is ready." },
    {
      type: "resource_link",
      name: "Engine reference",
      uri: "https://example.test/engine/reference",
    },
    {
      type: "resource",
      resource: {
        uri: "file:///fixture/engine-notes.txt",
        mimeType: "text/plain",
        text: "Embedded engine notes",
      },
    },
    { type: "image", data: pngImageBase64, mimeType: "image/png" },
  ])
    update(sessionId, { sessionUpdate: "agent_message_chunk", content })
}
let createdId
let prompt
const historyCwd = process.env.ACP_HISTORY_CWD ?? process.cwd()
const remoteIds = ["fixture:history/first", "fixture:history/second"]
let resumedId
let pendingPermission
let steeringPrompt
let effort = "fast"
let accessMode = process.env.ACP_TEST_INITIAL_ACCESS_MODE ?? "default"
let executionMode = "auto"
let parentHistory
let forkedFrom
const accessOptions = [
  { id: "default", name: "Default" },
  { id: "full-access", name: "Full access" },
  { id: "plan", name: "Plan" },
]
const antigravityModelOption = {
  type: "select",
  id: "model",
  name: "Model",
  category: "model",
  currentValue: "fixture-model",
  options: [{ value: "fixture-model", name: "Fixture Model" }],
}
const configOptions = () => [
  ...(permissionFixture || process.env.ACP_TEST_INCLUDE_MODEL
    ? [antigravityModelOption]
    : []),
  ...(mode === "config-bypass"
    ? [
        {
          type: "select",
          id: "access",
          name: "Session mode",
          category: "mode",
          currentValue: accessMode,
          options: accessOptions.map(({ id, name }) => ({ value: id, name })),
        },
      ]
    : []),
  ...(mode === "config-bypass" || permissionFixture
    ? [
        {
          type: "select",
          id: permissionFixture ? "mode" : "collaboration_mode",
          name: "Execution mode",
          category: "mode",
          currentValue: executionMode,
          options: [
            { value: "default", name: "Default" },
            { value: "accept-edits", name: "Accept edits" },
            { value: "auto", name: "Auto" },
          ],
        },
      ]
    : []),
  {
    type: "select",
    id: "thought_level",
    name: "Reasoning level",
    category: "thought_level",
    currentValue: effort,
    options: [
      {
        group: "reasoning-modes",
        name: "Reasoning modes",
        options: [
          { value: "fast", name: "Fast" },
          { value: "deep", name: "Deep" },
        ],
      },
    ],
  },
]
createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line)
  if (m.method === "initialize") {
    if (
      permissionFixture &&
      process.argv.includes("--dangerously-skip-permissions")
    )
      process.exit(23)
    if (
      m.params.protocolVersion !== 1 ||
      m.params.clientCapabilities.terminal !== false ||
      m.params.clientCapabilities.fs.readTextFile !== false
    )
      process.exit(12)
    reply(m.id, {
      protocolVersion: mode === "v2" ? 2 : 1,
      agentCapabilities: {
        ...(["history", "load", "load-media"].includes(mode)
          ? { loadSession: true }
          : {}),
        ...(["config", "fork"].includes(mode)
          ? { promptCapabilities: { image: true, embeddedContext: true } }
          : {}),
        sessionCapabilities:
          mode === "fork"
            ? { fork: {} }
            : mode.startsWith("close-")
              ? { close: {} }
              : permissionFixture ||
                  [
                    "history",
                    "resume",
                    "config",
                    "rejected-new",
                    "stall-new",
                    "stall-config",
                  ].includes(mode)
                ? { resume: {}, list: {} }
                : mode.startsWith("catalog-")
                  ? { list: {} }
                  : {},
      },
      authMethods: [],
      ...(mode.startsWith("agy-")
        ? {
            agentInfo: {
              name: "Antigravity ACP Server",
              version: permissionFixture ? "1.5.25" : mode.slice(4),
            },
          }
        : {}),
      ...(mode === "steering"
        ? { _meta: { steering: { supported: true } } }
        : {}),
    })
  } else if (m.method === "session/list") {
    if (mode === "catalog-hang") {
      process.stderr.write(`catalog pending ${process.pid}\n`)
      return
    }
    if (mode === "catalog-malformed") {
      reply(m.id, {
        sessions: [{ sessionId: "invalid", cwd: "relative-path" }],
      })
      return
    }
    if (
      permissionFixture ||
      ["resume", "config", "rejected-new"].includes(mode)
    ) {
      reply(m.id, { sessions: [] })
      return
    }
    if (mode !== "history") process.exit(22)
    if (m.params.cwd !== undefined && m.params.cwd !== historyCwd) {
      reply(m.id, { sessions: [] })
      return
    }
    if (m.params.cursor === undefined)
      reply(m.id, {
        sessions: [
          {
            sessionId: remoteIds[0],
            cwd: historyCwd,
            title: "History notes",
            updatedAt: "2026-11-29T10:00:00Z",
          },
        ],
        nextCursor: "page:2/+==",
      })
    else if (m.params.cursor === "page:2/+==")
      reply(m.id, {
        sessions: [
          {
            sessionId: remoteIds[1],
            cwd: historyCwd,
            title: "Older history",
            updatedAt: null,
          },
        ],
        nextCursor: null,
      })
    else
      send({
        id: m.id,
        error: { code: -32602, message: "Unknown history cursor" },
      })
  } else if (
    m.method === "session/new" ||
    (mode === "fork" && m.method === "session/fork")
  ) {
    if (mode === "history") {
      send({
        id: m.id,
        error: {
          code: -32601,
          message: "New sessions are unavailable in this fixture",
        },
      })
      return
    }
    if (mode === "rejected-new") {
      process.stderr.write(`child ${process.pid}\n`)
      reply(m.id, {})
      return
    }
    if (mode === "stall-new") {
      process.stderr.write(`child ${process.pid}\n`)
      return
    }
    const sessionId = `external-session-${process.pid}`
    if (m.method === "session/fork") forkedFrom = m.params.sessionId
    if (process.env.ACP_TEST_MCP_SERVERS)
      writeFileSync(
        process.env.ACP_TEST_MCP_SERVERS,
        JSON.stringify(m.params.mcpServers),
      )
    parentHistory = m.params.mcpServers.find(
      ({ name }) => name === "yakitori_parent_history",
    )
    createdId = sessionId
    if (mode === "isolated" && realpathSync(m.params.cwd) !== process.cwd())
      process.exit(20)
    update(sessionId, {
      sessionUpdate: "available_commands_update",
      availableCommands:
        mode === "config"
          ? [{ name: "status", description: "Show engine status" }]
          : [],
    })
    reply(m.id, {
      sessionId,
      ...(permissionFixture ||
      ["config", "config-bypass", "stall-config"].includes(mode)
        ? { configOptions: configOptions() }
        : mode.startsWith("agy-")
          ? { configOptions: [antigravityModelOption] }
          : {}),
      ...(mode === "legacy-bypass"
        ? {
            modes: { currentModeId: accessMode, availableModes: accessOptions },
          }
        : {}),
    })
  } else if (m.method === "session/set_mode" && mode === "legacy-bypass") {
    accessMode = m.params.modeId
    reply(m.id, {})
  } else if (m.method === "session/set_config_option") {
    if (mode === "stall-config") {
      process.stderr.write(`child ${process.pid}\n`)
      return
    }
    if (mode === "config-bypass" && m.params.configId === "access") {
      accessMode = m.params.value
      reply(m.id, { configOptions: configOptions() })
      return
    }
    if (
      (mode === "config-bypass" &&
        m.params.configId === "collaboration_mode") ||
      (permissionFixture && m.params.configId === "mode")
    ) {
      if (!["default", "accept-edits", "auto"].includes(m.params.value))
        process.exit(24)
      executionMode = m.params.value
      reply(m.id, { configOptions: configOptions() })
      return
    }
    if (
      (!permissionFixture && !["config", "config-bypass"].includes(mode)) ||
      m.params.configId !== "thought_level" ||
      m.params.value !== "deep"
    )
      process.exit(17)
    effort = m.params.value
    reply(m.id, { configOptions: configOptions() })
  } else if (m.method === "session/close") {
    const expected = createdId ?? process.env.ACP_CLOSE_SESSION_ID
    if (
      !mode.startsWith("close-") ||
      (expected
        ? m.params.sessionId !== expected
        : !/^external-session-\d+$/.test(m.params.sessionId))
    )
      process.exit(20)
    if (mode === "close-stall") return
    if (mode === "close-unknown")
      send({ id: m.id, error: { code: -32002, message: "Unknown session" } })
    else if (mode === "close-error")
      send({
        id: m.id,
        error: { code: -32000, message: "Session close denied" },
      })
    else reply(m.id, {})
  } else if (m.method === "session/resume" || m.method === "session/load") {
    if (mode === "history" && !remoteIds.includes(m.params.sessionId)) {
      send({
        id: m.id,
        error: { code: -32602, message: "Unknown historical session" },
      })
      return
    }
    resumedId = m.params.sessionId
    if (m.method === "session/resume") {
      if (
        !permissionFixture &&
        [
          "history",
          "resume",
          "config",
          "rejected-new",
          "stall-new",
          "stall-config",
        ].includes(mode) === false
      )
        process.exit(13)
    } else if (mode === "history") {
      update(resumedId, {
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text: "Earlier historical question" },
      })
      text(resumedId, "Saved history reply")
    } else if (mode === "load") {
      if (process.env.ACP_LOAD_FAILURE) {
        text(resumedId, "incomplete history")
        if (process.env.ACP_LOAD_FAILURE === "eof") process.exit(3)
        send({ id: m.id, error: { code: -32603, message: "Load failed" } })
        return
      }
      text(resumedId, "replayed history")
    } else if (mode === "load-media") {
      const user = (messageId, content) =>
        update(m.params.sessionId, {
          sessionUpdate: "user_message_chunk",
          messageId,
          content,
        })
      user("older-user", { type: "text", text: "First historical message" })
      user("media-user", { type: "text", text: "Second historical message" })
      user("media-user", {
        type: "image",
        mimeType: "image/png",
        data: pngImageBase64,
      })
      user("media-user", {
        type: "resource",
        resource: {
          uri: "https://example.test/history.txt",
          mimeType: "text/plain",
          text: "Historical attachment contents",
        },
      })
      update(m.params.sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Reasoning from history." },
      })
      text(m.params.sessionId, "Replayed reply")
    } else process.exit(14)
    reply(
      m.id,
      permissionFixture
        ? { configOptions: configOptions() }
        : mode.startsWith("agy-")
          ? { configOptions: [antigravityModelOption] }
          : {},
    )
  } else if (m.method === "session/prompt") {
    prompt = m
    const prefix = m.params.prompt[0].text
    const isSideChat = prefix?.startsWith("Yakitori side conversation request ")
    const content = (isSideChat ? m.params.prompt[1]?.text : prefix) ?? ""
    if (content === "hold for steer") {
      steeringPrompt = m
      text(m.params.sessionId, "Original prompt is running.")
      return
    }
    if (content === "steer with permission" && steeringPrompt) {
      reply(steeringPrompt.id, { stopReason: "end_turn" })
      steeringPrompt = undefined
      pendingPermission = m
      send({
        id: "permission:opaque",
        method: "session/request_permission",
        params: {
          sessionId: m.params.sessionId,
          toolCall: { toolCallId: "tool1", title: "Finish steering" },
          options: [
            {
              optionId: "opaque:allow/once",
              name: "Allow this",
              kind: "allow_once",
            },
          ],
        },
      })
      return
    }
    if (content === "inspect access mode") {
      text(m.params.sessionId, `Access mode: ${accessMode}`)
      reply(m.id, { stopReason: "end_turn" })
      return
    }
    if (content === "inspect inherited context") {
      text(
        m.params.sessionId,
        forkedFrom ? `Forked ${forkedFrom}\n${prefix}` : prefix,
      )
      reply(m.id, { stopReason: "end_turn" })
      return
    }
    if (mode === "handoff" && content === "produce long tool result") {
      update(m.params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "notes",
        kind: "execute",
        title: "Read generated notes",
        rawInput: { command: "cat notes.txt" },
        rawOutput: {
          output: `${"a".repeat(4095)}💡${"b".repeat(66_000)} FINAL_NOTE`,
        },
        status: "completed",
      })
      text(m.params.sessionId, "The notes were read before this turn failed.")
      send({
        id: m.id,
        error: { code: -32603, message: "Fixture turn failed" },
      })
      return
    }
    const attachmentCommand = "read parent attachments "
    if (
      (mode === "handoff" && content === "read omitted notes") ||
      content.startsWith(attachmentCommand)
    ) {
      const client = new Client({ name: "side-fixture", version: "1" })
      try {
        await client.connect(
          new StdioClientTransport({
            command: parentHistory.command,
            args: parentHistory.args,
            env: Object.fromEntries(
              parentHistory.env.map(({ name, value }) => [name, value]),
            ),
            stderr: "ignore",
          }),
        )
        const { tools } = await client.listTools()
        const call = (arguments_) =>
          client.callTool({ name: tools[0].name, arguments: arguments_ })
        const read = async (arguments_) =>
          JSON.parse((await call(arguments_)).content[0].text)
        if (content.startsWith(attachmentCommand)) {
          const results = []
          for (const args of JSON.parse(
            content.slice(attachmentCommand.length),
          )) {
            try {
              const result = await call(args)
              const block = result.content[0]
              if (block.type === "text") {
                results.push({
                  text: block.text,
                  isError: result.isError ?? false,
                })
                continue
              }
              const { mimeType } = block.resource ?? block
              const bytes = Buffer.from(
                block.resource?.blob ?? block.data,
                "base64",
              )
              results.push({
                type: block.type,
                mimeType,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              })
            } catch (error) {
              results.push({ code: error.code })
            }
          }
          text(
            m.params.sessionId,
            JSON.stringify({
              results,
              prefix,
              onlyText: m.params.prompt.every((block) => block.type === "text"),
            }),
          )
          reply(m.id, { stopReason: "end_turn" })
          return
        }
        const { itemIds } = await read({})
        let offset
        let full = ""
        let pages = 0
        do {
          const page = await read({ itemId: itemIds[0], offset })
          full += page.text
          offset = page.nextOffset
          pages++
        } while (offset !== undefined && pages < 50)
        const denied = await read({ itemId: "user:after-fork" })
        text(
          m.params.sessionId,
          JSON.stringify({
            itemIds,
            readOnly: tools[0].annotations.readOnlyHint,
            complete:
              offset === undefined &&
              full.includes("cat notes.txt") &&
              full.includes("aaaa💡bbbb") &&
              full.endsWith(" FINAL_NOTE"),
            denied,
          }),
        )
        reply(m.id, { stopReason: "end_turn" })
      } catch (error) {
        send({ id: m.id, error: { code: -32603, message: String(error) } })
      } finally {
        await client.close()
      }
      return
    }
    if (content === "continue history") {
      if (!resumedId || m.params.sessionId !== resumedId) process.exit(23)
      text(resumedId, "Continued original history")
      reply(m.id, { stopReason: "end_turn" })
      return
    }
    if (content === "Use the quote" || content === "Use the output quote") {
      const quote = m.params.prompt[1]
      const expected =
        content === "Use the output quote"
          ? "The ACP resource is ready."
          : "Engine received the image."
      if (
        mode !== "config" ||
        quote?.type !== "text" ||
        !quote.text.includes(`"text":${JSON.stringify(expected)}`) ||
        !quote.text.includes('"source":')
      )
        process.exit(19)
      text(m.params.sessionId, "Engine received the quote.")
      reply(m.id, { stopReason: "end_turn" })
      return
    }
    if (content?.trim() === "Check the image") {
      const image = m.params.prompt.find((part) => part.type === "image")
      if (
        mode !== "config" ||
        image?.mimeType !== "image/png" ||
        typeof image.data !== "string" ||
        !image.data.startsWith("iVBORw0KGgo")
      )
        process.exit(18)
      text(m.params.sessionId, "Engine received the image.")
      reply(m.id, { stopReason: "end_turn" })
      return
    }
    if (content === "background") {
      const sessionId = m.params.sessionId
      // One write puts the prompt response and the unsolicited requests in one transport chunk.
      const late = [
        { id: m.id, result: { stopReason: "end_turn" } },
        {
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Scheduled work" },
            },
          },
        },
        {
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "late",
              status: "in_progress",
              title: "Scheduled tool",
            },
          },
        },
        {
          method: "session/request_permission",
          id: "late-request",
          params: {
            sessionId,
            toolCall: { toolCallId: "late", title: "Approve scheduled tool" },
            options: [
              {
                optionId: "allow-late",
                name: "Allow once",
                kind: "allow_once",
              },
            ],
          },
        },
      ]
      process.stdout.write(
        late
          .map(
            (message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
          )
          .join(""),
      )
      return
    }
    if (content === "wake" || content === "overlap") {
      const chunk = (sessionUpdate, messageId, value) =>
        update(m.params.sessionId, {
          sessionUpdate,
          messageId,
          content: { type: "text", text: value },
        })
      if (content === "wake") {
        reply(m.id, { stopReason: "end_turn" })
        chunk("agent_message_chunk", "scheduled-message", "Morning")
        chunk("agent_thought_chunk", "scheduled-thought", "Considering")
      } else {
        chunk("agent_message_chunk", "foreground-message", "Here")
        chunk("agent_message_chunk", "scheduled-message", " update")
        chunk("agent_thought_chunk", "scheduled-thought", " details")
        text(m.params.sessionId, " you go")
        reply(m.id, { stopReason: "end_turn" })
      }
      return
    }
    if (content === "who") {
      text(m.params.sessionId, process.cwd())
      reply(m.id, { stopReason: "end_turn" })
      return
    }
    if (content === "die") return process.exit(3)
    if (content.startsWith("descendant:")) {
      const [, pipes, heartbeat] = content.split(":")
      const child = spawn(
        process.execPath,
        [
          "-e",
          `const fs = require('node:fs'); process.on('SIGTERM', () => {}); setInterval(() => fs.appendFileSync(process.argv[1], '.'), 20); process.send('ready')`,
          heartbeat,
        ],
        {
          stdio: [
            "ignore",
            pipes === "inherit" ? "inherit" : "ignore",
            pipes === "inherit" ? "inherit" : "ignore",
            "ipc",
          ],
        },
      )
      child.once("message", () => process.exit(0))
      return
    }
    if (content === "malformed") return process.stdout.write("invalid json\n")
    if (content === "partial") {
      const frame = Buffer.from(
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: m.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "partial: 焼き鳥" },
            },
          },
        })}\n`,
      )
      const split = frame.indexOf(Buffer.from("焼")) + 1
      process.stdout.write(frame.subarray(0, split))
      setTimeout(() => {
        process.stdout.write(frame.subarray(split))
        reply(m.id, { stopReason: "end_turn" })
      }, 10)
      return
    }
    text(m.params.sessionId, "first")
    if (permissionFixture && content === "inspect mode and process") {
      text(
        m.params.sessionId,
        `Mode: ${executionMode}; process: ${process.pid}`,
      )
      reply(m.id, { stopReason: "end_turn" })
    } else if (
      [
        "permission",
        "cancel-permission",
        "fail after permission",
        "disconnect after permission",
      ].includes(content)
    ) {
      pendingPermission = m
      send({
        id: "permission:opaque",
        method: "session/request_permission",
        params: {
          sessionId: m.params.sessionId,
          toolCall: {
            toolCallId: "tool1",
            title: "Run fixture command",
            rawInput: { command: "echo fixture" },
          },
          options: [
            ...(permissionFixture
              ? [
                  {
                    optionId: "opaque:allow/always",
                    name: "Allow forever",
                    kind: "allow_always",
                  },
                ]
              : []),
            {
              optionId: "opaque:allow/once",
              name: "Allow this",
              kind: "allow_once",
            },
            { optionId: "opaque:deny", name: "Reject", kind: "reject_once" },
          ],
        },
      })
    } else if (content === "structured") {
      update(m.params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "edit_fixture",
        title: "Edit the fixture",
        kind: "edit",
        status: "completed",
        locations: [
          { path: "/fixture/fixture.txt", line: 2 },
          { path: "/fixture/related.txt", line: 7 },
          { path: "/fixture/fixture.txt", line: 2 },
        ],
        content: [
          {
            type: "diff",
            path: "fixture.txt",
            oldText: "before\n",
            newText: "after\n",
          },
        ],
      })
      update(m.params.sessionId, {
        sessionUpdate: "plan",
        entries: [
          {
            content: "Check the fixture",
            status: "completed",
            priority: "high",
          },
        ],
      })
      text(m.params.sessionId, "The ACP fixture is ready.")
      reply(m.id, { stopReason: "end_turn" })
    } else if (content === "output-media") {
      update(m.params.sessionId, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Plan the ACP fixture image." },
      })
      outputMedia(m.params.sessionId)
      setTimeout(() => reply(m.id, { stopReason: "end_turn" }), 1500)
    } else if (content === "invalid-stop") reply(m.id, {})
    else if (content === "cancel") {
      /* only finish after cancel notification */
    } else if (content === "callbacks")
      send({
        id: "unsupported",
        method: "fs/read_text_file",
        params: { sessionId: m.params.sessionId, path: "/tmp/file" },
      })
    else {
      update(m.params.sessionId, {
        sessionUpdate: "tool_call",
        toolCallId: "t",
        title: "Example",
        status: "completed",
      })
      reply(m.id, { stopReason: "end_turn" })
    }
  } else if (m.id === "late-request") {
    update(prompt.params.sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "late",
      status:
        m.result.outcome.optionId === "allow-late" ? "completed" : "failed",
    })
  } else if (m.id === "permission:opaque") {
    const pendingText = pendingPermission.params.prompt[0].text
    if (pendingText === "disconnect after permission") process.exit(3)
    if (pendingText === "fail after permission") reply(prompt.id, {})
    else if (pendingText === "cancel-permission") {
      if (m.result.outcome.outcome !== "cancelled") process.exit(15)
    } else {
      const sessionId = prompt.params.sessionId
      text(sessionId, m.result.outcome.optionId)
      const trigger = process.env.ACP_BACKGROUND_PERMISSION_TRIGGER
      if (trigger)
        watchFile(trigger, { interval: 20 }, (file) => {
          if (file.size === 0) return
          unwatchFile(trigger)
          send({
            id: "late-request",
            method: "session/request_permission",
            params: {
              sessionId,
              toolCall: { toolCallId: "late", title: "Approve scheduled tool" },
              options: [
                {
                  optionId: "allow-late",
                  name: "Allow once",
                  kind: "allow_once",
                },
              ],
            },
          })
        })
      reply(prompt.id, { stopReason: "end_turn" })
    }
  } else if (m.id === "unsupported") {
    if (m.error?.code !== -32601) process.exit(16)
    reply(prompt.id, { stopReason: "end_turn" })
  } else if (m.method === "session/cancel") {
    if ("id" in m) process.exit(17)
    const gate = process.env.ACP_CANCEL_GATE
    if (gate) {
      writeFileSync(`${gate}.requested`, "")
      while (!existsSync(gate)) await delay(25)
    } else {
      await delay(40)
    }
    text(m.params.sessionId, "cancellation tail")
    if (prompt?.params.sessionId !== m.params.sessionId) process.exit(21)
    reply(prompt.id, { stopReason: "cancelled" })
  }
})
