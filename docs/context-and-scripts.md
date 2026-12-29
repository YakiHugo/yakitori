# Context, scripts and measurement

## What remains visible

Native requests keep earlier tool images in order while their history remains
active. Sending another screenshot does not evict the first one. Model
capabilities and media limits still apply on each request. See
[image preparation](image-preparation.md) for provider-specific conversions.

A background summary can be prepared while tools run. The main request keeps
its original prefix until a checkpoint is needed. An adopted draft covers the
prefix it sampled, leaving later tool results in place. If the newest batch
alone crosses the automatic summary trigger, the model gets a chance to use it
before another summary. The input window and media limits still apply.

Local summaries can carry a bounded list of saved files, newest messages first.
For example, a screenshot may be listed by path. The model can use `view_image`
to inspect the pixels again. Large text results can be read with `read_file`.
The list shares the byte allowance of one tool result and can omit older paths.
Restoring a path confers no edit permission. Original receipts and files live
with their session and remain subject to session retention.

## Choosing a tool

Use `grep` for a known text pattern and `read_file` for a specific range.
Concurrent results from one model response share a text budget. A line in the
middle of a long file can be missing from a preview. For work that needs several
reads, filtering or joins, `run_script` can inspect each tool reply and return
the relevant data in one small result.

For example, pass `["first.log", "second.log"]` as `arguments` and this
function body as `code` to collect a marker from each short log.

```js
return await Promise.all(args.map(async path => {
  const reply = await tools.call("read_file", { path })
  if (!reply.ok || reply.truncated) return { path, error: reply.message }
  const text = reply.content.map(part => part.text).join("")
  return { path, firstVisibleAlert: text.match(/ALERT_[0-9]+/)?.[0] ?? null }
}))
```

The per-tool preview and script bridge limits still apply. A missing match
only describes the returned text. For a deferred tool, `await tools.search(query,
limit)` returns callable definitions including `name` and `inputSchema`.
Search uses a child call. Each child goes through normal approval and execution
recording. Use `show(reply)` to include that reply's media and saved files.
Other child files stay out of the script's checkpoint file list.

Await all calls. The VM starts fresh for each script. After 12 consecutive
identical settled observations or failures with the same effective arguments,
the next identical serial request stops the script before dispatch. A hook
that changes the page number can keep a paginated read moving. Repeated image,
PDF and saved web page reads compare content across fresh file addresses.
Pending observations, successful writes and concurrent calls do not establish
a settled polling loop.
Check completed child receipts before retrying a script with side effects.

## Reading the journal locally

Set `DATABASE` to the path of a native `sessions.sqlite` and `SESSION` to the
session ID. The raw export can contain prompts, file contents and tool inputs.
Pipe it directly to the local reader to avoid saving another copy.

```sh
node scripts/export-session.ts --database "$DATABASE" --session "$SESSION" |
  node scripts/measure-desktop.ts --scripts -

node scripts/export-session.ts --database "$DATABASE" --session "$SESSION" |
  node scripts/measure-desktop.ts --context -
```

Forks and side chats can include earlier work from other sessions. Each
report marks those turns with `inherited: true`. Exclude them when totaling
the current session's own usage. Turn IDs can repeat across sessions.

`--scripts` includes direct-only turns. `modelVisibleResultBytes` counts the
final root tool projections once, including `scriptResultBytes`.
`nestedResultBytes` counts the children's projected content separately.
Adding those two totals would double-count forwarded results. Text uses UTF-8
bytes. Media uses payload sizes. These measurements exclude schemas, script
source, transport encoding and history replay.

`reducedPriorResults` and `removedPriorResultBytes` count earlier results
that shrank as the batch filled up. Repeated adjustments count once per
result, from its first recorded size to its final size. Initial clipping can be
invisible to this measurement. Verify the returned data against an independent
expected result before drawing conclusions from smaller payloads.

`--context` reports input, output and cache reads when available. The cache
read fraction is cached input divided by total input. `firstRequest` refers to
foreground sampling. Background usage includes discarded summaries. Both
are subsets of the turn total. `firstRequestAfterLoad` marks sampling after
loading prior history and `firstRequestOnFork` marks the first retained turn
with a recorded foreground sampling marker belonging to the fork. Manual
checkpoints and local request construction failures do not consume the marker.
Reverting a later turn preserves that distinction. Unknown values can appear
as `null`. A retry's cache usage cannot fill in a missing first measurement.

`compactionWaitMs` counts time spent waiting for a summary and applying a
checkpoint, including the durable write and updating the input estimate.
For example, a draft that finishes during tool execution and takes 50 ms
to apply adds 50 ms of wait. If it still takes 100 ms after the loop starts
waiting, the same checkpoint adds 150 ms. The draft's total preparation
time is also reported in `backgroundMs`. These durations can overlap.

The bundled price estimates describe token costs. Subscription quota is
reported separately by the account provider.

### Request timing

To inspect individual attempts without printing prompts or tool arguments,
filter the same export locally with `jq`. Older records lack timing data.

```sh
node scripts/export-session.ts --database "$DATABASE" --session "$SESSION" |
  jq -c --arg session "$SESSION" '
    select(.threadId == $session and .item.type == "model_attempt") |
    .item | {turnId} + (.attempt | {origin, outcome, timing})'
```

Group attempts by `origin.callId`. `retryDelayMs` is the proposed delay
after a failure. `retryWaitMs` on the next attempt measures the actual wait
before it started. Recovery on the same backend can shorten a network wait.
`durationMs` measures the attempt itself. Milestones such as `headersMs`,
`firstEventMs` and `firstOutputMs` are offsets from its start. For example,
subtract `headersMs` from `firstEventMs` to get the interval from HTTP response
headers to the first decoded stream event. The first output can be reasoning
or a tool call. Missing fields mean that the milestone was unavailable.

For Responses requests, compare `requestedServiceTier` with the tier the
provider reported in `responseServiceTier`. For Codex HTTP requests,
`requestBytes` measures the uncompressed JSON and `sentBytes` sums all
request bodies handed to the transport. Check `sendCount` for a credential
retry or a fallback after HTTP 415. These counts exclude HTTP headers.
