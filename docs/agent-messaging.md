# Agent messaging and recovery boundary

The subagent controller coordinates members of one registered root tree. It does not
accept arbitrary historical Session IDs as execution targets. The reference
boundary is Codex's [V2 agent API and message delivery modes](https://github.com/openai/codex/blob/8c0f7011674145da7e10627769fb221c74fbf7a0/codex-rs/core/src/agent/api.rs).
Yakitori keeps its existing Session-owned execution and persistence paths.

## Compatibility and intentional changes

The model-facing `send_message` and `followup_task` names, input schemas, and
success-result fields are unchanged. `BoundAgentControl.followup` adds an
optional stable `messageId`; the tool supplies its call ID. Existing callers
that omit it continue to work, but each invocation is a distinct request.
Queue-only messages retain their existing durable ID format.

A running `followup_task` now uses the recipient Session's atomic steering
boundary. It is consumed by the current Turn at a safe sampling boundary,
including after a pending tool finishes. Previously every follow-up queued a
separate Turn. If the recipient has already stopped accepting steering, the
controller queues a new Turn behind its existing worker. Idle follow-ups also
start a new Turn. Follow-ups retain the recipient's configured model instead
of replacing it with the sender's model; spawn overrides are unchanged.

`wait_agent` can now return `reason: "closed"` when its tree or agent closes.
Path-prefix listing matches whole task-path segments. Interrupting the root or
oneself is rejected. Existing ID, canonical-path, and caller-relative child
addressing remain available; siblings use an ID or canonical path.

The internal runtime adapter now implements `steerChild`, which returns false
when a fresh Turn must be queued. This is an internal adapter contract change,
not a new HTTP/RPC endpoint. No GUI integration, automatic task-dispatch policy,
default provider/model, or admission limits are changed.

## What an acceptance receipt means

- QueueOnly (`send_message`) appends an attributed message to Session history
  and waits for the existing persistence barrier. It does not start an idle
  recipient. Reusing the same sender/call ID deduplicates the stored message,
  including after Session reload.
- TriggerTurn (`followup_task`) acknowledges admission. Accepted steering is
  held by the active Session until the processor records it at a safe boundary;
  a new queued Turn is held by the controller until Session launch. These
  pre-recording states are not a crash-durable task queue.
- Concurrent or subsequent follow-up retries with the same sender/call ID are
  coalesced in a live controller. Once Session input is recorded, its persisted
  receipt also prevents a restart/reload retry from starting another Turn.
  Reusing an ID for different content is an error, not a new task.
- Acceptance does not mean the model read, acted on, or completed the message.
  There is no exactly-once model-consumption or external-side-effect guarantee.
  Callers must inspect outcomes and make consequential effects idempotent.
- Completion delivery uses the existing stable terminal-record ID and retry
  path. Retrying delivery does not rerun the child.

## Waiting and lifecycle

Mailbox wake notifications are separate from the message text in Session
history. An arrival before `wait` subscribes remains observable by its next
successful wait. Cancellation and a deadline that wins the race do not consume
later notifications. These notification bits are process-local; they are not a
persisted unread cursor or evidence of model consumption. Reloaded history
remains the durable message source.

Closing first fences the subtree, wakes its waiters, and settles admitted
message operations before unregistering actors. Old bound controllers cannot
send, spawn, or interrupt through a reused path. Recovery registers and
validates the complete parent chain before replaying completion notifications;
an invalid or outside-tree parent fails recovery without delivering that
result to an unrelated Session.

## Independent sessions

`server/session-collaboration.ts` binds the same six tools to a source session
and turn. Native turns call `runtime/tools/thread-collaboration.ts` directly.
For ACP main sessions, the built-in `yakitori` MCP server exposes those same
schemas and handlers through the per-connection host relay. Only a foreground
turn can invoke the relay. Access to other histories and message delivery use
the host approval flow. No renderer, user MCP configuration or second agent loop
is required. ACP engines must support the MCP servers supplied by their client.

Within one foreground turn, `list_models`, `list_threads`, `read_thread`
and `wait_threads` may run together. The ACP relay advertises these tools
as read-only, without waiving history approvals. `create_thread` and
`send_message_to_thread` wait for earlier operations and run exclusively;
later reads cannot overtake them. All relay connections for that turn share
the queue. Ending the turn cancels queued calls and drains active ones.

Example (using IDs from the local test engine):

1. `list_models({engine:"reviewer"})` discovers models, their effort IDs and
   `defaultEffort`. Without a filter it lists all engines without starting an
   ACP process per entry. `null` values are unknown; a targeted query may use a
   disposable catalog session, without sending a model prompt. Per-model
   defaults can be configured in `~/.yakitori/config.toml` or a trusted
   project's `.yakitori/config.toml` under
   `[thread_defaults.<engine>.<model>]` (`reasoning_effort = "..."`), which
   `list_models` reports as `defaultEffort` and `create_thread` applies when
   `reasoning_effort` is omitted.
2. `create_thread({engine:"reviewer", model:"slow", reasoning_effort:"max",
   message:"Review this change", request_id:"review-1"})` creates a normal
   conversation in the same workspace and project, not a subagent.
3. Given receipt `r`, use `wait_threads({requests:[{thread_id:r.threadId,
   turn_id:r.turnId,request_id:r.requestId}]})`, then
   `read_thread({thread_id:r.threadId,item_id:answerItemIds[0]})` for an
   answer. `send_message_to_thread` follows up in the same conversation.

In normal mode `wait_threads` defaults to 30 seconds. Zero polls once.
A native call can wait up to 300 seconds. On the ACP relay, long waits return after at most
45 seconds of waiting to leave room under common MCP client deadlines
([T3 Code's wait policy](https://github.com/pingdotgg/t3code/blob/d0ef07d09/apps/server/src/mcp/threadAccess.ts#L381-L405)).
For example, if a 50-second wait is still running, `reason:"continue"` and
`nextTimeoutMs:5000` tell the caller to repeat **only** `wait_threads` with
the original `requests` and `timeout_ms:5000`. `reason:"timeout"` means the
wait budget is spent, not that the recipient stopped. A client with a shorter
RPC deadline should request shorter waits.

Its tool vocabulary follows Codex's
[dynamic thread tools](https://github.com/openai/codex/blob/9a8a85bc539325f2819dd0717f88b6ba6286495e/codex-rs/tui/src/dynamic_tools.rs)
(local reference dated 2026-10-22).
Yakitori's multi-provider messages cannot carry an unpaired provider-specific
tool output, so a native recipient receives a fixed developer trust wrapper
around a JSON payload with source provenance. ACP only supports a prompt, so
its attribution and trust warning travel as text. Neither grants authorization.

A durable admission receipt, recorded model-context consumption, and a terminal
Turn are distinct facts. Restart recovery exposes incomplete delivery rather
than automatically replaying an unconsumed task. The send request is not a
guarantee of exactly-once model execution or external effects. Result tracking
is request/Turn-specific and never automatically starts a callback Turn in the
source. A caller that wants further work decides explicitly after reading the
result.

Creation copies neither conversation history nor permission overrides. A
subagent, side session or turn receiving an agent task cannot recursively
create roots. A durable source/request reservation maps identical retries to
one recipient. Reusing the key with changed arguments is a conflict. Native
creation uses the GUI session handler, a public `provider/model` selection and
the recipient's admission journal. External creation uses the GUI engine
registry, applies the model before resolving its effort control and verifies
both before sending. Arbitrary config IDs and permission modes are not inputs.
External receipts describe observed activity (`consumed:null`); a queued
request resolves to the engine turn when dispatched. An interrupted wait never
cancels that turn. External reads page through observed text, not private
engine context or reasoning.

There is no second V1/V2 engine or rollout migration. New configurations enable
the current tools by default. The optional collaboration configuration marker
allows a one-time extension of known historical complete default tool lists;
unknown/restricted lists and current explicit overrides remain unchanged. Old
rollout records are not rewritten.

Search reuses the existing visible-conversation index: titles, user input and
final assistant answers. Tool results, reasoning, other-agent messages and raw
runtime events are not searched. Paginated transcript reading exposes recorded
model content, including those messages, but excludes opaque provider replay
state. Its snapshot metadata explicitly reports when newer items are available;
restart reading without a cursor to include them. Raw runtime-event analytics
and cross-machine discovery are separate future boundaries.

### Mate work mode

`session/mateMode` reads a conversation's mode when given only `sessionId`.
On an idle native main chat with a matching Mate and revision, set `mode` to
`super_agent` or `normal` (the default). The choice survives restart locally
and applies only to that conversation. ACP sessions, side chats, subagents
and independent workers created by `create_thread` cannot enable it.
WeChat users with full access can use `/mode`, `/mode super` and `/mode normal`
in eligible chats created through WeChat. Switching modes leaves engine choice,
tool approvals, channel permissions and session bindings unchanged.

For example, a user asks their Mate in Super Agent mode to investigate a
failing test. The Mate can use `create_thread` to ask a worker for the failing
command and a minimal reproduction. It saves `threadId`, `turnId` and `requestId`
from the receipt and reports that the task was accepted. The worker runs
independently. Completion never starts a callback turn in the foreground chat.

When the user asks for progress, the Mate checks that receipt with `wait_threads`.
During foreground Super Agent turns the host checks once, even if the caller
requests a longer timeout. If work is ongoing, the Mate can report that and
return control. On completion it checks `completionReason`, reads the reported
`answerItemIds` with `read_thread` and verifies the reproduction before reporting
success. Agent-delivered tasks run without foreground coordination instructions.
