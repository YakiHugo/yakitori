import { bindExecution, testTurnContext } from "../support/session-execution.ts"
import { describe, expect, it } from "vitest"
import type {
  AgentGraphStore,
  ThreadSpawnEdge,
} from "../../src/core/agent-graph-store.ts"
import type { SessionTaskRunner } from "../../src/core/session.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createSessionId } from "../../src/kernel/ids.ts"
import type { AgentControl } from "../../src/runtime/agent-control.ts"
import { createAgentRuntime } from "../../src/runtime/agent-runtime.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { createMultiAgentTools } from "../../src/runtime/tools/multi-agent.ts"
import {
  canonicalToolName,
  plainToolName,
} from "../../src/runtime/tools/tool-name.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { MemoryThreadStore } from "../core/memory-thread-store.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createFauxProvider } from "../support/faux-provider.ts"

const TARGET = { provider: "faux", model: "scripted" }

describe("agent runtime", () => {
  it("wakes wait_agent for a separately delivered message while the child keeps running", async () => {
    const store = new MemoryThreadStore()
    const graph = memoryGraphStore()
    const controls = new Map<string, AgentControl>()
    const childCompletion = deferred<void>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        controls.set(stored.metadata.id, runtime.registerThread(stored))
        return {
          ...immediateProcessor(),
          createTask(snapshot, input) {
            return {
              async run(session, execution) {
                await session.beginExecution(
                  execution,
                  testTurnContext(snapshot, input),
                )
                await session.recordInitialInput(execution)
                await childCompletion.promise
                return undefined
              },
              async abort() {
                childCompletion.resolve()
              },
            }
          },
        }
      },
    })
    try {
      const root = await manager.createThread()
      const control = controls.get(root.id)
      if (control === undefined) throw new Error("missing root control")
      const parent = control.bind(root.id, TARGET)
      const child = await parent.spawn({
        taskName: "report_progress",
        message: "work",
        agentType: "general",
        forkTurns: "none",
      })
      await expect
        .poll(() => manager.getThread(child.agentId)?.agentStatus)
        .toBe("running")
      const tool = createMultiAgentTools().find(
        (tool) => canonicalToolName(tool.toolName) === "wait_agent",
      )
      if (tool === undefined) throw new Error("missing wait_agent tool")
      const waiting = tool.execute(
        { timeout_ms: 300_000 },
        {
          workspaceRoot: process.cwd(),
          agentControl: parent,
        },
      )
      await control.bind(child.agentId, TARGET).sendMessage({
        target: "/root",
        message: "Still working; first finding is ready.",
      })
      await expect(waiting).resolves.toMatchObject({
        ok: true,
        output: { timedOut: false, reason: "mailbox", updates: [] },
      })
      expect(manager.getThread(child.agentId)?.agentStatus).toBe("running")
      const messages = (await store.readThread(root.id))?.rollout.filter(
        (record) => record.item.type === "agent_message",
      )
      expect(messages).toHaveLength(1)
      expect(JSON.stringify(messages)).toContain(
        "Still working; first finding is ready.",
      )
      childCompletion.resolve()
      await expect(parent.wait(1_000)).resolves.toMatchObject({
        reason: "status",
        updates: [{ agentId: child.agentId, status: { completed: "" } }],
      })
      await expect(
        tool.execute(
          { timeout_ms: 0 },
          {
            workspaceRoot: process.cwd(),
            agentControl: parent,
          },
        ),
      ).resolves.toMatchObject({
        ok: true,
        output: { timedOut: true, reason: "timeout", updates: [] },
      })
    } finally {
      childCompletion.resolve()
      await runtime.close()
      await manager.shutdown()
    }
  })

  it("delivers a running follow-up after the pending tool without reentering the turn", async () => {
    const store = new MemoryThreadStore()
    const graph = memoryGraphStore()
    const controls = new Map<string, AgentControl>()
    const toolEntered = deferred<void>()
    const releaseTool = deferred<void>()
    const provider = createFauxProvider([
      {
        stopReason: "tool_use",
        content: [{ type: "tool_call", id: "held", name: "hold", input: {} }],
      },
      { content: [{ type: "text", text: "handled together" }] },
      { content: [{ type: "text", text: "next task done" }] },
    ])
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return createTurnProcessor({
          stream: provider.stream,
          agentControl: control,
          loadProjectInstructions: async () => undefined,
          toolRegistry: createToolRegistry([
            {
              toolName: plainToolName("hold"),
              description: "Hold the tool boundary for the test.",
              inputSchema: { type: "object" },
              effect: "observe",
              approvalRequirement: { kind: "none" },
              async execute() {
                toolEntered.resolve()
                await releaseTool.promise
                return { ok: true, content: "released", output: "released" }
              },
            },
          ]),
        })
      },
    })
    try {
      const root = await manager.createThread({
        workingDirectory: process.cwd(),
        mateId: "mate_test",
        mateRevisionId: "mate_revision_test",
      })
      const control = controls.get(root.id)
      if (control === undefined) throw new Error("missing root control")
      const parent = control.bind(root.id, TARGET, async () => ({
        current: TARGET,
        resolve: (selection) => selection,
        models: [{ provider: "faux", model: "recipient_model" }],
      }))
      const child = await parent.spawn({
        taskName: "worker",
        message: "first",
        agentType: "general",
        forkTurns: "none",
        model: "faux/recipient_model",
      })
      await expect.poll(() => provider.callCount).toBe(1)
      await toolEntered.promise
      const turnId = manager.getThread(child.agentId)?.snapshot().activeTurnId
      const followup = {
        target: child.agentId,
        message: "also verify this",
        messageId: "during_tool",
      }
      await Promise.all([parent.followup(followup), parent.followup(followup)])
      expect(provider.callCount).toBe(1)
      expect(manager.getThread(child.agentId)?.snapshot().activeTurnId).toBe(
        turnId,
      )
      releaseTool.resolve()
      await expect(parent.wait(1_000)).resolves.toMatchObject({
        reason: "status",
        updates: [{ status: { completed: "handled together" } }],
      })
      const request = provider.requests[1]
      expect(request?.target.model).toBe("recipient_model")
      const incoming = request?.messages.filter(
        (message) =>
          message.role === "user" &&
          message.content.some(
            (block) =>
              block.type === "text" && block.text.includes("also verify this"),
          ),
      )
      expect(incoming).toHaveLength(1)
      expect(incoming?.[0]).toMatchObject({
        content: [
          {
            type: "text",
            text: expect.stringContaining('from="/root" type="new_task"'),
          },
        ],
      })
      expect(request?.messages).toContainEqual(
        expect.objectContaining({ role: "tool", toolCallId: "held" }),
      )
      expect(
        (await store.readThread(child.agentId))?.rollout.filter(
          ({ item }) => item.type === "turn_started",
        ),
      ).toHaveLength(1)

      await manager.closeThread(child.agentId)
      await parent.sendMessage({
        target: child.agentId,
        message: "mail for later",
        messageId: "queued",
      })
      expect(provider.callCount).toBe(2)
      expect(manager.getThread(child.agentId)?.agentStatus).toEqual({
        completed: "handled together",
      })
      await control
        .bind(root.id, { provider: "faux", model: "different_caller" })
        .followup({
          target: child.agentId,
          message: "next task",
          messageId: "idle_turn",
        })
      await expect(parent.wait(1_000)).resolves.toMatchObject({
        reason: "status",
        updates: [{ status: { completed: "next task done" } }],
      })
      expect(provider.requests[2]?.target.model).toBe("recipient_model")
      expect(JSON.stringify(provider.requests[2]?.messages)).toContain(
        "mail for later",
      )
      expect(
        (await store.readThread(child.agentId))?.rollout.filter(
          ({ item }) => item.type === "turn_started",
        ),
      ).toHaveLength(2)
      await parent.followup({
        target: child.agentId,
        message: "next task",
        messageId: "idle_turn",
      })
      expect(provider.callCount).toBe(3)
    } finally {
      releaseTool.resolve()
      await runtime.close()
      await manager.shutdown()
    }
  })

  it.each([
    { scenario: "retained", messageIndex: 1, reuse: true },
    { scenario: "in an unfinished batch", messageIndex: 4, reuse: false },
    { scenario: "from another model", messageIndex: 1, reuse: false },
  ])("forks only completed history without parent grants when the token anchor is $scenario", async ({
    scenario,
    messageIndex,
    reuse,
  }) => {
    const store = new MemoryThreadStore()
    const graph = memoryGraphStore()
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        controls.set(stored.metadata.id, runtime.registerThread(stored))
        return immediateProcessor()
      },
    })
    const previousModel = {
      provider: "codex",
      model: "previous",
      compactionHash: "compatibility-one",
    }
    try {
      const root = await manager.createThread({
        projectId: "project_test",
        initialContext: {
          sourceThreadId: "source",
          previousModel,
          activeContextTokens: 12_345,
          tokenAnchor: {
            provider: previousModel.provider,
            model: previousModel.model,
            messageIndex,
            historyAnchorTokens: 12_000,
            autoCompactPrefillTokens: 2_000,
          },
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "original task" }],
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "existing progress" }],
            },
            {
              role: "assistant",
              content: [
                { type: "tool_call", id: "read", name: "read_file", input: {} },
              ],
            },
            {
              role: "tool",
              toolCallId: "read",
              content: [{ type: "text", text: "existing evidence" }],
              fileObservations: [
                {
                  path: "/source",
                  kind: "whole_file_read",
                  sha256: "a".repeat(64),
                  complete: true,
                },
              ],
            },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_call",
                  id: "pending",
                  name: "read_file",
                  input: {},
                },
                {
                  type: "tool_call",
                  id: "spawn",
                  name: "spawn_agent",
                  input: {},
                },
              ],
            },
          ],
        },
      })
      const control = controls.get(root.id)
      if (control === undefined) throw new Error("missing root control")
      const target = scenario === "from another model" ? TARGET : previousModel
      const child = await control.bind(root.id, target).spawn({
        taskName: "child",
        message: "continue",
        agentType: "general",
        forkTurns: "all",
      })
      await control.bind(root.id, target).wait(1_000)
      const context = manager.getThread(child.agentId)?.snapshot().context
      expect(
        manager.getThread(child.agentId)?.snapshot().metadata.projectId,
      ).toBe("project_test")
      expect(context?.previousModel).toEqual(previousModel)
      expect(context?.activeContextTokens).toBe(12_345)
      if (reuse) {
        expect(context?.contextTokenHistoryAnchorItemId).toBe(
          context?.history[1]?.id,
        )
        expect(context?.contextTokenHistoryAnchorItemId).not.toBe(
          root.snapshot().context.history[1]?.id,
        )
        expect(context).toMatchObject({
          contextTokenHistoryAnchorTokens: 12_000,
          contextTokenProvider: previousModel.provider,
          contextTokenModel: previousModel.model,
          autoCompactPrefillTokens: 2_000,
        })
      } else {
        expect(context?.contextTokenHistoryAnchorItemId).toBeUndefined()
        expect(context?.contextTokenHistoryAnchorTokens).toBeUndefined()
        expect(context?.autoCompactPrefillTokens).toBeUndefined()
      }
      const inherited = context?.history.map(({ item }) => item) ?? []
      const parentHistory = root
        .snapshot()
        .context.history.map(({ item }) => item)
      expect(inherited.slice(0, 3)).toEqual(parentHistory.slice(0, 3))
      expect(inherited[3]).toEqual({
        role: "tool",
        toolCallId: "read",
        content: [{ type: "text", text: "existing evidence" }],
        fileObservations: [
          {
            path: "/source",
            kind: "ranged_read",
            sha256: "a".repeat(64),
            complete: false,
          },
        ],
      })
      expect(parentHistory[3]).toMatchObject({
        fileObservations: [{ kind: "whole_file_read", complete: true }],
      })
      expect(JSON.stringify(inherited)).not.toMatch(/spawn_agent|pending/)
      expect(
        (await store.readThread(child.agentId))?.rollout.some(
          ({ item }) =>
            item.type === "model_context" &&
            item.settings.compactionHash === "compatibility-one",
        ),
      ).toBe(true)
    } finally {
      await runtime.close()
      await manager.shutdown()
    }
  })
  it("omits spawn at the depth limit but keeps it visible while the last execution slot is occupied", async () => {
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "worker done" }] },
      { content: [{ type: "text", text: "leaf done" }] },
    ])
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: memoryGraphStore().store,
      getThreadManager: () => manager,
      maxDepth: 2,
      maxConcurrentAgents: 2,
    })
    manager = new ThreadManager({
      store: new MemoryThreadStore(),
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return createTurnProcessor({
          stream: provider.stream,
          agentControl: control,
          toolRegistry: createToolRegistry(createMultiAgentTools()),
          loadProjectInstructions: async () => undefined,
        })
      },
    })
    try {
      const root = await manager.createThread({
        initialContext: {
          sourceThreadId: "source",
          messages: [
            {
              role: "user",
              content: [{ type: "text", text: "previous request" }],
            },
            {
              role: "assistant",
              content: [
                {
                  type: "tool_call",
                  id: "search",
                  name: "tool_search",
                  toolKind: "tool_search",
                  input: {},
                },
              ],
            },
            {
              role: "tool",
              toolCallId: "search",
              content: [{ type: "text", text: "configure_model_sources" }],
              toolSearch: {
                tools: [
                  "configure_model_sources",
                  "create_thread",
                  "list_agents",
                ].map((name) => ({
                  name,
                  description: name,
                  inputSchema: { type: "object" },
                })),
              },
            },
          ],
        },
        workingDirectory: process.cwd(),
        mateId: "mate_test",
        mateRevisionId: "mate_revision_test",
      })
      const control = controls.get(root.id)
      if (!control) throw new Error("missing agent control")
      const task = {
        message: "inspect",
        agentType: "general",
        forkTurns: "all",
      } as const
      const parent = control.bind(root.id, TARGET)
      const worker = await parent.spawn({ ...task, taskName: "worker" })
      await parent.wait(1_000)
      const actor = control.bind(worker.agentId, TARGET)
      const leaf = await actor.spawn({ ...task, taskName: "leaf" })
      await expect
        .poll(() => manager.getThread(leaf.agentId)?.agentStatus)
        .toEqual({ completed: "leaf done" })
      // The inherited transcript still contains the original search. Replaying
      // it on the provider wire must not re-advertise parent-only capabilities.
      const discovery = provider.requests[0]?.messages.find(
        (message) => message.role === "tool" && message.toolCallId === "search",
      )
      expect(discovery).toMatchObject({
        toolSearch: {
          tools: [{ name: "list_agents", description: "list_agents" }],
        },
      })
      expect(JSON.stringify(discovery)).not.toMatch(
        /configure_model_sources|create_thread/,
      )
      expect(JSON.stringify(root.snapshot().context.history)).toContain(
        "create_thread",
      )
      const names = provider.requests.map((request) =>
        request.tools.map(({ name }) => name),
      )
      expect(names[0]).toContain("spawn_agent")
      expect(names[1]).not.toContain("spawn_agent")
      expect(names[1]).toContain("send_message")
      expect(JSON.stringify(provider.requests[1]?.messages)).toContain(
        "Delegation depth 2 has been reached.",
      )
    } finally {
      await runtime.close()
      await manager.shutdown()
    }
  })

  it("shares rollout exhaustion across real parent and child Turns", async () => {
    const store = new MemoryThreadStore()
    const graph = memoryGraphStore()
    const controls = new Map<string, AgentControl>()
    const provider = createFauxProvider([
      {
        content: [{ type: "text", text: "root done" }],
        usage: { outputTokens: 30 },
      },
      {
        content: [{ type: "text", text: "child result" }],
        usage: { outputTokens: 30 },
      },
    ])
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    const rolloutBudget = {
      limitTokens: 50,
      reminderAtRemainingTokens: [25],
      samplingTokenWeight: 1,
      prefillTokenWeight: 1,
    }
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored, rolloutBudget)
        controls.set(stored.metadata.id, control)
        return createTurnProcessor({
          stream: provider.stream,
          agentControl: control,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        })
      },
    })
    try {
      const root = await manager.createThread({
        workingDirectory: process.cwd(),
        mateId: "mate_test",
        mateRevisionId: "mate_revision_test",
      })
      await root.startIfIdle({
        content: inputFixture([{ type: "text" as const, text: "Start." }]),
      })
      await expect
        .poll(() => root.agentStatus)
        .toEqual({ completed: "root done" })
      const control = controls.get(root.id)
      if (control === undefined) throw new Error("missing root control")
      const child = await control.bind(root.id, TARGET).spawn({
        taskName: "child",
        message: "Continue.",
        agentType: "general",
        forkTurns: "none",
      })
      await expect
        .poll(() => manager.getThread(child.agentId)?.agentStatus)
        .toEqual({
          errored: "Session rollout token budget exceeded.",
        })
      expect(controls.get(child.agentId)?.rolloutBudget).toBe(
        control.rolloutBudget,
      )
      expect(JSON.stringify(provider.requests[1]?.messages)).toContain(
        "20 weighted tokens",
      )
      await root.startIfIdle({
        content: inputFixture([{ type: "text" as const, text: "Try again." }]),
      })
      await expect
        .poll(() => root.agentStatus)
        .toEqual({ errored: "Session rollout token budget exceeded." })
      expect(provider.callCount).toBe(2)
      const childHistory = await store.readThread(child.agentId)
      expect(JSON.stringify(childHistory?.rollout)).toContain(
        '"outputTokens":30',
      )
    } finally {
      await runtime.close()
      await manager.shutdown()
    }
  })

  it("rolls back child registration when graph persistence fails", async () => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return immediateProcessor()
      },
    })
    const root = await manager.createThread({
      workingDirectory: "/workspace",
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    const rootControl = controls.get(root.id)
    if (rootControl === undefined) throw new Error("missing root control")
    graph.failNextUpsert()

    await expect(
      rootControl.bind(root.id, TARGET).spawn({
        taskName: "retryable",
        message: "first attempt",
        agentType: "general",
        forkTurns: "none",
      }),
    ).rejects.toThrow("graph write failed")
    const rootAgent = rootControl.bind(root.id, TARGET)
    const spawned = await rootAgent.spawn({
      taskName: "retryable",
      message: "second attempt",
      agentType: "general",
      forkTurns: "none",
    })
    expect(spawned).toMatchObject({ path: "/root/retryable" })
    await rootAgent.wait(1_000)

    await runtime.discardThread(spawned.agentId)
    await expect(
      rootAgent.spawn({
        taskName: "retryable",
        message: "replacement",
        agentType: "general",
        forkTurns: "none",
      }),
    ).resolves.toMatchObject({ path: "/root/retryable" })

    await runtime.close()
    await manager.shutdown()
  })

  it.each([
    "truncated",
    "refused",
  ] as const)("retains a completed child's %s reason and answer after unloading", async (reason) => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        controls.set(stored.metadata.id, runtime.registerThread(stored))
        return {
          ...immediateProcessor(),
          createTask(snapshot, input) {
            const context = testTurnContext(snapshot, input)
            return {
              async run(session, execution) {
                await session.beginExecution(execution, context)
                const turnRuntime = bindExecution(session, execution)
                await turnRuntime.recordInitialInput()
                const answer = (id: string, text: string) => ({
                  id,
                  turnId: input.submissionId,
                  createdAt: "2026-10-02T00:00:00.000Z",
                  item: {
                    role: "assistant" as const,
                    content: [{ type: "text" as const, text }],
                  },
                })
                await turnRuntime.recordConversationItems([
                  answer("answer_one", "Con"),
                  answer("answer_two", "tinuation."),
                ])
                return {
                  reason,
                  answerItemIds: ["answer_one", "answer_two"],
                }
              },
            }
          },
        }
      },
    })
    try {
      const root = await manager.createThread({
        workingDirectory: "/workspace",
      })
      const control = controls.get(root.id)
      if (control === undefined) throw new Error("missing root control")
      const agent = control.bind(root.id, TARGET)
      const child = await agent.spawn({
        taskName: "partial",
        message: "work",
        agentType: "general",
        forkTurns: "none",
      })
      expect((await agent.wait(1_000)).updates).toMatchObject([
        { status: { completed: "Continuation.", reason } },
      ])
      const notification = (await store.readThread(root.id))?.rollout
        .flatMap(({ item }) =>
          item.type === "agent_message" && item.item.item.role === "user"
            ? item.item.item.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
            : [],
        )
        .find((text) => text.includes("<subagent_notification"))
      expect(notification).toContain(`status="completed" reason="${reason}"`)
      expect(notification).toContain("Continuation.")
      await manager.closeThread(child.agentId)
      expect(await agent.list()).toMatchObject([
        { status: { completed: "Continuation.", reason } },
      ])
    } finally {
      await runtime.close()
      await manager.shutdown()
    }
  })

  it("deduplicates a recovered completion notification after restart", async () => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    let firstManager: ThreadManager
    const firstControls = new Map<string, AgentControl>()
    const firstRuntime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => firstManager,
    })
    firstManager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = firstRuntime.registerThread(stored)
        firstControls.set(stored.metadata.id, control)
        return immediateProcessor()
      },
    })
    const root = await firstManager.createThread({
      workingDirectory: "/workspace",
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    const firstControl = firstControls.get(root.id)
    if (firstControl === undefined) throw new Error("missing root control")
    const child = await firstControl.bind(root.id, TARGET).spawn({
      taskName: "completed",
      message: "work",
      agentType: "general",
      forkTurns: "none",
    })
    await firstControl.bind(root.id, TARGET).wait(1_000)
    expect(await notificationCount(store, root.id)).toBe(1)
    await firstRuntime.close()
    await firstManager.shutdown()

    let secondManager: ThreadManager
    let secondControl: AgentControl | undefined
    const secondRuntime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => secondManager,
    })
    const recoveredBudget = {
      limitTokens: 1,
      reminderAtRemainingTokens: [],
      samplingTokenWeight: 1,
      prefillTokenWeight: 1,
    }
    secondManager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = secondRuntime.registerThread(stored, recoveredBudget)
        if (stored.metadata.id === root.id) secondControl = control
        return immediateProcessor()
      },
    })
    await secondManager.resumeThread(root.id)
    if (secondControl === undefined) throw new Error("missing restored control")
    const restoredControl = secondControl
    await restoredControl.bind(root.id, TARGET).list()
    await restoredControl.bind(root.id, TARGET).wait(1_000)

    expect(await notificationCount(store, root.id)).toBe(1)
    await expect(restoredControl.bind(root.id, TARGET).list()).resolves.toEqual(
      [expect.objectContaining({ agentId: child.agentId })],
    )
    expect(() =>
      restoredControl.rolloutBudget.recordUsage({ outputTokens: 2 }),
    ).toThrow("Session rollout token budget exceeded")
    await secondRuntime.close()
    await secondManager.shutdown()
  })

  it("keeps a child provisional until its graph edge commits", async () => {
    const graph = memoryGraphStore()
    const gate = graph.blockNextUpsert()
    graph.failNextUpsert()
    const store = new MemoryThreadStore()
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return immediateProcessor()
      },
    })
    const root = await manager.createThread()
    const control = controls.get(root.id)
    if (control === undefined) throw new Error("missing root control")
    const spawning = control.bind(root.id, TARGET).spawn({
      taskName: "provisional",
      message: "work",
      agentType: "general",
      forkTurns: "none",
    })
    const childId = await gate.entered.promise

    await expect(control.bind(root.id, TARGET).list()).resolves.toEqual([])
    expect(() => control.bind(childId, TARGET)).toThrow("not registered")
    gate.release.resolve()
    await expect(spawning).rejects.toThrow("graph write failed")
    expect(await store.readThread(childId)).toBeUndefined()

    await runtime.close()
    await manager.shutdown()
  })

  it("reconciles a stale edge after graph deletion fails", async () => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return immediateProcessor()
      },
    })
    const root = await manager.createThread()
    const control = controls.get(root.id)
    if (control === undefined) throw new Error("missing root control")
    const child = await control.bind(root.id, TARGET).spawn({
      taskName: "stale",
      message: "work",
      agentType: "general",
      forkTurns: "none",
    })
    await control.bind(root.id, TARGET).wait(1_000)
    graph.failNextDelete()

    await expect(runtime.discardThread(child.agentId)).rejects.toThrow(
      "graph delete failed",
    )
    expect(await store.readThread(child.agentId)).toBeUndefined()
    await expect(
      graph.store.listThreadSpawnDescendants(root.id),
    ).resolves.toContain(child.agentId)
    await runtime.discardThread(child.agentId)
    await expect(
      graph.store.listThreadSpawnDescendants(root.id),
    ).resolves.not.toContain(child.agentId)
    await expect(
      control.bind(root.id, TARGET).spawn({
        taskName: "stale",
        message: "replacement",
        agentType: "general",
        forkTurns: "none",
      }),
    ).resolves.toMatchObject({ path: "/root/stale" })

    await runtime.close()
    await manager.shutdown()
  })

  it("keeps a parent reachable when deepest-first subtree deletion fails", async () => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    const controls = new Map<string, AgentControl>()
    let manager: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return immediateProcessor()
      },
    })
    const root = await manager.createThread()
    const control = controls.get(root.id)
    if (control === undefined) throw new Error("missing root control")
    const parent = await control.bind(root.id, TARGET).spawn({
      taskName: "parent",
      message: "work",
      agentType: "general",
      forkTurns: "none",
    })
    await control.bind(root.id, TARGET).wait(1_000)
    const grandchild = await control.bind(parent.agentId, TARGET).spawn({
      taskName: "grandchild",
      message: "work",
      agentType: "general",
      forkTurns: "none",
    })
    await control.bind(parent.agentId, TARGET).wait(1_000)
    store.failNextDeleteThreadId = grandchild.agentId

    await expect(runtime.discardThread(parent.agentId)).rejects.toThrow(
      "thread delete failed",
    )
    expect(await store.readThread(parent.agentId)).toBeDefined()
    expect(await store.readThread(grandchild.agentId)).toBeDefined()
    await expect(
      graph.store.listThreadSpawnDescendants(root.id),
    ).resolves.toEqual([parent.agentId, grandchild.agentId])

    await runtime.discardThread(parent.agentId)
    expect(await store.readThread(parent.agentId)).toBeUndefined()
    expect(await store.readThread(grandchild.agentId)).toBeUndefined()
    await expect(
      graph.store.listThreadSpawnDescendants(root.id),
    ).resolves.toEqual([])

    await runtime.close()
    await manager.shutdown()
  })

  it("reconciles interrupted and pre-graph children after process loss", async () => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    let firstManager: ThreadManager
    const firstRuntime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => firstManager,
    })
    firstManager = new ThreadManager({
      store,
      createTurnProcessor: (stored) => {
        firstRuntime.registerThread(stored)
        return immediateProcessor()
      },
    })
    const root = await firstManager.createThread()
    await firstRuntime.close()
    await firstManager.shutdown()

    const interruptedId = await createStoredChild({
      store,
      rootThreadId: root.id,
      taskName: "interrupted",
      path: "/root/interrupted",
      withStartedTurn: true,
    })
    await graph.store.upsertThreadSpawnEdge({
      parentThreadId: root.id,
      childThreadId: interruptedId,
    })
    const provisionalId = await createStoredChild({
      store,
      rootThreadId: root.id,
      taskName: "provisional",
      path: "/root/provisional",
      withStartedTurn: false,
    })

    let secondManager: ThreadManager
    let control: AgentControl | undefined
    const secondRuntime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => secondManager,
    })
    secondManager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const registered = secondRuntime.registerThread(stored)
        if (stored.metadata.id === root.id) control = registered
        return immediateProcessor()
      },
    })
    await secondManager.resumeThread(root.id)
    if (control === undefined) throw new Error("missing restored control")
    await expect(control.bind(root.id, TARGET).list()).resolves.toMatchObject([
      { agentId: interruptedId, status: "interrupted" },
      {
        agentId: provisionalId,
        status: {
          errored:
            "Agent spawn was interrupted before its initial task started.",
        },
      },
    ])
    const updates: import("../../src/runtime/agent-control.ts").AgentUpdate[] =
      []
    for (let attempt = 0; attempt < 4; attempt += 1) {
      updates.push(...(await control.bind(root.id, TARGET).wait(250)).updates)
      if (new Set(updates.map((update) => update.agentId)).size === 2) break
    }
    expect(updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: interruptedId,
          status: "interrupted",
        }),
        expect.objectContaining({
          agentId: provisionalId,
          status: {
            errored:
              "Agent spawn was interrupted before its initial task started.",
          },
        }),
      ]),
    )

    await expect(
      graph.store.listThreadSpawnDescendants(root.id),
    ).resolves.toEqual([interruptedId, provisionalId].sort())
    const storedRoot = await store.readThread(root.id)
    const notifications =
      storedRoot?.rollout.filter(
        (record) => record.item.type === "agent_message",
      ) ?? []
    const notificationText = notifications
      .flatMap((record) =>
        record.item.type === "agent_message" &&
        record.item.item.item.role === "user"
          ? record.item.item.item.content
              .filter((block) => block.type === "text")
              .map((block) => block.text)
          : [],
      )
      .join("\n")
    expect(notificationText).toContain('status="interrupted"')
    expect(notificationText).toContain(
      "Agent spawn was interrupted before its initial task started.",
    )
    const interruptedNotification = notifications.find(
      (record) =>
        record.item.type === "agent_message" &&
        record.item.item.item.role === "user" &&
        record.item.item.item.content.some(
          (block) =>
            block.type === "text" && block.text.includes('/root/interrupted"'),
        ),
    )
    expect(
      interruptedNotification?.item.type === "agent_message"
        ? interruptedNotification.item.messageId
        : undefined,
    ).toMatch(/_3$/)

    await secondRuntime.close()
    await secondManager.shutdown()
  })

  it("cancels a child run interrupted before its resumed thread starts", async () => {
    const graph = memoryGraphStore()
    const store = new MemoryThreadStore()
    const controls = new Map<string, AgentControl>()
    const resumeEntered = deferred<void>()
    const resumeRelease = deferred<void>()
    let startedAfterClose = false
    let interceptResumeFor: string | undefined
    let manager!: ThreadManager
    const runtime = createAgentRuntime({
      graphStore: graph.store,
      getThreadManager: () => manager,
    })
    manager = new ThreadManager({
      store,
      createTurnProcessor(stored) {
        const control = runtime.registerThread(stored)
        controls.set(stored.metadata.id, control)
        return {
          createTask() {
            return {
              async run(_session, execution) {
                if (stored.metadata.id === interceptResumeFor) {
                  startedAfterClose = true
                  await new Promise<void>((resolve) => {
                    execution.signal.addEventListener("abort", () => resolve(), {
                      once: true,
                    })
                  })
                }
                return { answerItemIds: [] }
              },
            }
          },
        }
      },
    })
    const root = await manager.createThread()
    const control = controls.get(root.id)
    if (control === undefined) throw new Error("missing root control")
    const child = await control.bind(root.id, TARGET).spawn({
      taskName: "worker",
      message: "initial",
      agentType: "general",
      forkTurns: "none",
    })
    await control.bind(root.id, TARGET).wait(1_000)

    interceptResumeFor = child.agentId
    const originalResume = manager.resumeThread.bind(manager)
    let blockChildResume = false
    manager.resumeThread = async (threadId) => {
      if (threadId === child.agentId && blockChildResume) {
        blockChildResume = false
        resumeEntered.resolve()
        await resumeRelease.promise
        return originalResume(threadId)
      }
      return originalResume(threadId)
    }

    // Evict the idle child right after steerChild misses so runChild must
    // resume it through requireThread while closeAgent races to interrupt it.
    const liveChild = manager.getThread(child.agentId)
    if (liveChild === undefined) throw new Error("missing live child")
    const originalSteer = liveChild.steer.bind(liveChild)
    liveChild.steer = async (input, expectedTurnId) => {
      const result = await originalSteer(input, expectedTurnId)
      await manager.closeThread(child.agentId)
      blockChildResume = true
      return result
    }

    await control.bind(root.id, TARGET).followup({
      target: child.agentId,
      message: "second task",
    })
    await resumeEntered.promise

    const discarding = runtime.discardThread(root.id)
    await Promise.resolve()
    resumeRelease.resolve()
    await discarding

    expect(startedAfterClose).toBe(false)
    expect(await store.readThread(root.id)).toBeUndefined()
    expect(await store.readThread(child.agentId)).toBeUndefined()

    await runtime.close()
    await manager.shutdown()
  })
})

async function createStoredChild(input: {
  readonly store: MemoryThreadStore
  readonly rootThreadId: string
  readonly taskName: string
  readonly path: string
  readonly withStartedTurn: boolean
}): Promise<string> {
  const childId = createSessionId()
  const now = new Date().toISOString()
  await input.store.createThread({
    id: childId,
    conversationId: input.rootThreadId,
    parentThreadId: input.rootThreadId,
    createdAt: now,
    updatedAt: now,
    metadata: {
      agent: {
        version: 1,
        kind: "subagent",
        rootThreadId: input.rootThreadId,
        parentThreadId: input.rootThreadId,
        taskName: input.taskName,
        path: input.path,
        agentType: "general",
        depth: 1,
      },
    },
  })
  if (input.withStartedTurn) {
    await input.store.appendItems(childId, [
      {
        type: "turn_started",
        turnId: "turn_completed_before_loss",
        inputItemId: "input_completed_before_loss",
      },
      {
        type: "turn_completed",
        turnId: "turn_completed_before_loss",
        outcome: "completed",
      },
      {
        type: "turn_started",
        turnId: "turn_interrupted",
        inputItemId: "input_interrupted",
      },
    ])
  }
  await input.store.shutdownThread(childId)
  return childId
}

async function notificationCount(
  store: MemoryThreadStore,
  threadId: string,
): Promise<number> {
  const stored = await store.readThread(threadId)
  return (
    stored?.rollout.filter(
      (record) =>
        record.item.type === "agent_message" &&
        record.item.item.item.role === "user" &&
        record.item.item.item.content.some(
          (block) =>
            block.type === "text" &&
            block.text.includes("<subagent_notification"),
        ),
    ).length ?? 0
  )
}

function immediateProcessor(): SessionTaskRunner {
  return {
    createTask(_snapshot, input) {
      const context = {
        turnId: input.submissionId,
        selection: TARGET,
        configuration: SessionConfiguration.create({
          selection: TARGET,
          workspaceRoot: "/workspace",
          enabledTools: [],
          approvalPolicy: "always_approve",
          promptCacheKey: input.submissionId,
        }).snapshot,
      }
      return {
        async run(session, execution) {
          await session.beginExecution(execution, context)
        },
      }
    },
  }
}

function memoryGraphStore(): {
  readonly store: AgentGraphStore
  failNextUpsert(): void
  failNextDelete(): void
  blockNextUpsert(): {
    readonly entered: ReturnType<typeof deferred<string>>
    readonly release: ReturnType<typeof deferred<void>>
  }
} {
  const edges = new Map<string, ThreadSpawnEdge>()
  let shouldFail = false
  let shouldFailDelete = false
  let upsertGate:
    | {
        readonly entered: ReturnType<typeof deferred<string>>
        readonly release: ReturnType<typeof deferred<void>>
      }
    | undefined
  return {
    store: {
      async upsertThreadSpawnEdge(edge) {
        const gate = upsertGate
        upsertGate = undefined
        if (gate !== undefined) {
          gate.entered.resolve(edge.childThreadId)
          await gate.release.promise
        }
        if (shouldFail) {
          shouldFail = false
          throw new Error("graph write failed")
        }
        edges.set(edge.childThreadId, edge)
      },
      async deleteThreadEdges(threadId) {
        if (shouldFailDelete) {
          shouldFailDelete = false
          throw new Error("graph delete failed")
        }
        for (const [childThreadId, edge] of edges) {
          if (
            edge.parentThreadId === threadId ||
            edge.childThreadId === threadId
          ) {
            edges.delete(childThreadId)
          }
        }
      },
      async listThreadSpawnChildren(parentThreadId) {
        return Array.from(edges.values())
          .filter((edge) => edge.parentThreadId === parentThreadId)
          .map((edge) => edge.childThreadId)
          .sort()
      },
      async listThreadSpawnDescendants(rootThreadId) {
        const descendants: string[] = []
        let parents = [rootThreadId]
        while (parents.length > 0) {
          const children = Array.from(edges.values())
            .filter((edge) => parents.includes(edge.parentThreadId))
            .map((edge) => edge.childThreadId)
            .sort()
          descendants.push(...children)
          parents = children
        }
        return descendants
      },
    },
    failNextUpsert() {
      shouldFail = true
    },
    failNextDelete() {
      shouldFailDelete = true
    },
    blockNextUpsert() {
      const gate = {
        entered: deferred<string>(),
        release: deferred<void>(),
      }
      upsertGate = gate
      return gate
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
