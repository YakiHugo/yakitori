# Yakitori agent instructions

Yakitori is a local coding-agent harness and GUI built from scratch. Prioritize
one reliable Mate with tools, persistence and bounded subagents. Keep messaging
between independent sessions separate from parent control of subagents.
Shared task Rooms and persistent Mate memory are future work.

Propose updates when repeated work establishes a durable convention. Edit
`AGENTS.md` only at the user's request.

## Working with the user

- Answer in the user's language. Lead with the observable behavior and use
  a concrete example to explain unfamiliar terms, causes and trade-offs.
  For a diagnosis, review or plan alone, leave the implementation untouched.
- Check plans and handoffs against the current checkout. Raise concrete
  objections before building. Respect decisions the user has already made.
- Own engineering and architecture proposals instead of handing open-ended
  trade-offs back to the user to decide. Research mature implementations
  (local `.references/` and authoritative online sources), choose a concrete
  plan, and justify each decision with the reasoning and implementation
  evidence behind it. Escalate only genuine product requirements or
  preferences that evidence cannot resolve.
- When asked to implement, finish the requested stages and verify each as
  you go. Before reporting completion, check each agreed requirement and
  acceptance criterion against the result. Close unintended gaps. Explain
  necessary deviations, their impact and any missing verification. Be clear
  when only one stage of a larger plan is complete.
- Check the branch, worktree and existing diff before editing. Preserve
  concurrent work and keep unrelated changes out of commits. When asked to
  merge, isolate only the in-scope changes into a PR off `main` and enable
  auto-merge; wait for CI or confirm landing only when asked.

## Design and review

- Trace symptoms to the owner of the state and check its callers. For a
  flickering activity panel, for example, check event ordering and item
  identity before adding a timer to the renderer.
- Review the requested diff against the agreed plan. Separate new defects
  from pre-existing ones. Identify boundary problems, implementation defects,
  incomplete migrations and unused code. For non-obvious findings, explain
  the trigger, impact, adjacent contract and whether a local fix suffices.
- Breaking changes are fine. Add compatibility layers or migrations only for
  an explicit requirement. If existing data would become inaccessible, flag
  that before switching formats and distinguish a local repair from automatic
  upgrade behavior.

## Execution and UI

- **Native execution.** `src/core/` owns session lifecycle and persistence.
  `src/runtime/` runs the model and tool loop. Keep orchestration in Yakitori.
  New runtime dependencies need a concrete reason. Do not use LangGraph,
  AutoGen, OpenAI Agents SDK, Claude Agent SDK or equivalent frameworks.
  Ordinary frontend libraries are fine.
- **External engines.** An external engine connected over the Agent Client
  Protocol (ACP) owns its loop and context. Integrate it through
  `src/server/engines/`. Model providers supply inference within a loop.
- **History.** The SQLite journal is authoritative for native session history.
  Keep live display updates separate from durable records. When changing a
  derived view such as search or usage, check both incremental updates and
  rebuilds from the journal.
- **Conversation UI.** Share behavior between main and side chats. Separate
  differences in placement from differences in engine capabilities. Check
  each affected combination of pane and engine, especially for shared controls.
- **Tools.** Check whether an existing tool can express a proposed action.
  Keep its actual effect, permission decision, model instructions and approval
  UI consistent. Distinguish dispatching an action from observing its effect.
- **GUI copy.** Use the existing translator with English text as the key.
  Update the matching dictionary in `src/gui/i18n/zh-cn/` and preserve numbered
  placeholders.
- **UI/UX demos.** Every UI/UX change or proposal must include a demo image
  or concrete demo sample — capture the actual rendered UI for implemented
  changes, and provide a demo image, rendered mockup or runnable sample when
  proposing UI/UX designs.

## Local verification

Use pnpm. Check `package.json` for tool versions and scripts. Follow
`test/README.md` for test ownership, fixtures and coverage changes.

| Change | Local checks |
| --- | --- |
| Routine changes | Run `pnpm lint`, `pnpm typecheck` and `pnpm test <path>` for affected Vitest files. |
| Cross-module dependencies | Run `pnpm test test/architecture/module-boundaries.test.ts`. Keep dependency rules and diagnostics in that test. |
| Renderer or browser interactions | When a spec covers the change, run only the affected headless spec with `pnpm test:browser <spec>`. Run `pnpm build:gui` first if it serves `dist/gui`. |

Use `.test.ts` for new Node contracts and `.test.tsx` for happy-dom interactions.
Register new `test/smoke/*.spec.ts` files in the appropriate project's
`testMatch` in `playwright.config.ts` or Playwright will skip them.
For visual changes, inspect the rendered result in the affected state and
viewport and include a captured UI screenshot or demo sample with the result.

CI runs both Vitest projects and the full Chromium suite. The macOS Desktop
workflow covers native contracts, packaging, Electron bridges, sidecars,
filesystem integration, native dialogs and app lifecycle. Changes spanning
renderer and desktop need both lanes. Report the exact UI verification command
or URL and distinguish local results from pending or skipped checks.

Run `pnpm package`, `pnpm test:desktop-smoke`, `pnpm test:computer`,
`pnpm test:computer:live`, `pnpm test:computer:web` or `pnpm bench:computer`
locally only when the user explicitly requests local acceptance.
This also covers individual desktop specs and direct fixture launches.
Leave tests that can show windows or take focus to CI unless the user
explicitly requests that local interaction. Background Electron windows
can still appear on the user's desktop.
Use isolated homes, fixture credentials and loopback endpoints for tests.
Live provider checks need separate authorization, cost bounds and reporting.

Installed apps update themselves by building `main` from GitHub in a cached
shallow clone.

## Test design

- Default to no new test. Add one only for a plausible, consequential failure
  that existing checks miss. Prioritize core flows, permissions, external
  effects, data loss, recovery, ordering, concurrency and protocol boundaries.
- Skip or remove whole categories of low-risk tests without replacement,
  even if they provide the only coverage. Remove unused fixtures and runner
  entries with them.
- Review ordinary layout, styling, colors, animation, pixel alignment, wording,
  formatting and simple controls manually in the UI demo. Keep checks for real
  input failures, focus traps, isolation breaches and lost state.
- Skip static configuration lists, helper internals, mock call sequences,
  assertions that just repeat test setup and duplicate checks across layers.
  See `test/README.md` for examples.
- Give each risk one owner at the lowest stable boundary that can observe it.
  Extend a shared case before creating another file. A new provider, model,
  pane or RPC method alone does not justify a new suite. Add another layer
  only for a distinct consequential failure.
- Use integration tests for contracts spanning modules, storage, processes,
  network, Electron or concurrency. For restart recovery, reopen a real
  temporary SQLite store with a fresh manager. Coordinate races with explicit
  signals or bounded polling instead of sleeps.
- Derive expectations independently. Assert visible output, durable state or
  external effects. Assert interactions only when required by the contract,
  such as a retry budget, a persistence barrier or preventing duplicate effects.
- Name tests for the invariant. Add regression coverage for plausible
  recurrences that types, structure and existing tests do not already prevent
  or detect.
- Before fixing a failing CI test, explain the real scenario, its consequences
  and what other checks miss. Never change the product just to satisfy a
  low-value test.

## Implementation style

- Use narrow public interfaces and explicit names. Share code across modules
  only for multiple real callers or a durable domain concept. Prefer inline
  logic unless a helper enables reuse, names a concept or clarifies complex
  validation. Place helpers near the caller so the happy path is easy to follow.
- Catch expected operational failures where they map to an established error
  path. At a top-level boundary, report and clean up before rethrowing or
  exiting. Let unexpected errors and invariant violations surface.
- Avoid `any`. Infer local types and annotate exports and cross-module contracts.
  Use `readonly` for meaningful guarantees. When all fields are readonly, use
  `Readonly<T>`. Keep IDs as plain strings with descriptive fields, prefixed
  generators and validation at boundaries.
- Prefer `map`, `filter` and `flatMap` when clearer. Avoid star imports. Use
  aliases only to resolve collisions or clarify meaning. Load heavy optional
  modules with dynamic imports using literal paths.
- Comment on surprising constraints. Document rationale near the affected
  boundary and avoid duplicating behavior clear from code, types or tests.

## References and evidence

- Inspect local material in gitignored `.references/` without asking. Choose
  by relevance and currency, with no fixed ranking, exclusions or default
  architecture. Keep source, tests, builds and runtime independent of these
  files. Do not copy large blocks of code or prose.
- Code is authoritative for current behavior. Use docs for intent. For a
  comparison, explain what the reference actually does before proposing changes.
  Identify the revision, release or date. Flag stale checkouts when relevant.
  Label unofficial reconstructions and historical releases and limit claims to
  the behavior they demonstrate.
- Compare mechanisms, constraints, dependencies and execution ownership against
  Yakitori's needs. Ignore legacy paths unless we share the obligation.
  Support recommendations and deviations with implementation evidence. Project
  size and popularity cannot substitute for it. Ask only when an unresolved
  product preference or requirement affects the decision.
- Ground product limits, model capabilities, defaults and quotas in explicit
  requirements or authoritative first-party sources. For local safety limits
  such as cache sizes or timeouts, state the risk and justify the value with
  measurements, a relevant reference or a concrete resource bound.

## Git

- **Branches and titles.** Use `type/slug` branches with at most three
  hyphen-separated words after the slash, e.g. `fix/event-log`. Use
  `type(scope): summary` for commits and PR titles (scope optional; valid
  types: `feat`, `fix`, `docs`, `chore`, `refactor`, `test`).
- **PR granularity.** One PR delivers one independent goal that can be
  verified, merged and reverted on its own without leaving `main`
  half-migrated. If a title needs "and" to connect unrelated goals, or
  reverting part A would not require reverting part B, split into separate
  PRs. Keep preparatory refactors, incidental bug fixes and independent
  workstreams (such as separate storage migrations or separate engine
  integrations) in their own PRs rather than bundling them as multiple
  commits in one PR. Keep changes that form one causal chain (protocol,
  server, GUI and tests for the same behavior) together.
- **Commit granularity.** Within a PR, split commits by logical layer or
  dependency step (e.g. light prep refactor -> protocol/storage -> core or
  server logic -> GUI wiring) so each commit builds, passes its relevant
  checks and carries its own tests. Do not lump an entire multi-layer PR into
  one end-of-task commit, and do not leave `wip` or lint-fixup commits in the
  PR. Keep small single-layer fixes as a single commit.
- **Creating PRs from a session.** When asked to open a PR during or at the
  end of a session, do not blindly bundle all session changes into one PR.
  Review what the session actually changed and decide the number of PRs and
  their boundaries using the granularity rules above: put independent changes
  on separate branches off `main`, and split dependent work into ordered,
  independently landable slices (noting the dependency order) rather than
  combining unrelated changes.
- **PR body and merge.** Follow `.github/PULL_REQUEST_TEMPLATE.md` with the
  single goal, explicit out-of-scope items, exact verification commands and
  results and any high-risk surface impact. Keep UI demo screenshots in the
  conversation; do not script extra captures or push image blobs during merge
  just to embed them in the PR body. If local checks already passed in the
  workspace and no code changed during packaging, do not reinstall
  dependencies or rerun local checks before opening the PR — let CI verify
  the branch. Enable `gh pr merge --auto --squash --delete-branch` and report
  the PR URL immediately unless the user explicitly asks to wait for CI.
