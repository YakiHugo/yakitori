# Testing contracts

## Deciding what to automate

Start with no new test. Ask what could go wrong for the user, how it could
happen and which existing checks would miss it. If the cost is low or an
existing test would fail, stop. Otherwise extend the closest test that can
observe the failure. A new file needs a distinct responsibility.

| Change | Usually leave to review | Worth automating |
| --- | --- | --- |
| UI | Icons, layout, colors, animation, pixel alignment, wording, formatting, routine menu and tab clicks | IME accidentally submits, focus traps, inaccessible actions, draft loss, stale updates, secrets exposed in previews |
| Settings | Clicking every switch through component, RPC and browser tests | A stale write overwrites a newer edit, or switching accounts changes the wrong account |
| Providers | Static configuration and model lists, one full conversation per model or endpoint | Different wire formats, capability selection, limits, authentication, continuation ownership |
| Prompts and tools | Exact prose, labels or private helper calls | Missing or conflicting policy, unavailable tools advertised, wrong arguments sent, unauthorized or repeated effects |
| RPC and storage | Round trips of typed fixtures or another successful create/list flow | Invalid wire input, stale writers, recovery after a lost reply or a restart |
| Test infrastructure | Helper internals, scripted fake responses, assertions that only read back state the test set up | A harness leaking credentials, reaching the public network or hiding a real failure |

Manual review of the rendered UI demo is enough for ordinary visual changes.
Include a capture as described in `AGENTS.md`. Keep checks for consequential
failures even when the symptom is visual. For example, showing a failed write
as successful can cause data loss.

## Choosing how much to keep

- **One shared behavior, one case.** Pin the outcome in the store when both
  panes use the same state transition. Exercise both panes together if an
  action can accidentally target the other conversation.
- **Vary inputs only when they distinguish failures.** For image routing,
  use different user and tool images and check the actual request. Repeating
  that conversation for every model adds little. Cover a different size
  limit or serialization rule at the provider boundary.
- **Reserve browser runs for browser risks.** Keep a small set of critical
  journeys, including send and reload, permission before dispatch and recovery
  after a lost acknowledgement. Check ordinary settings and visual variants
  during review. Use real input for focus, shortcuts and editor behavior when
  a simulated event cannot reproduce the failure.
- **Reassess whole suites.** Even the only test for a low-risk behavior
  can go. Drop whole categories without recreating them at another layer.
  Keep consequential assertions in mixed cases and remove unused files,
  fixtures and runner entries.

## Ownership

- **Execution and recovery:** `runtime/turn-processor.test.ts` and
  `runtime/durable-turn-contracts.test.ts` own turn lifecycle, cancellation,
  tool effects and recovery. Use the real SQLite store
  when claiming durability; reopen it with a new manager when claiming restart
  recovery. A transport retry is not a promise of exactly-once external effects
  across an arbitrary process crash.
- **History and assets:** `core/thread-store-contracts.test.ts` and
  `kernel/rollout-assets.test.ts` own durable ordering, attachment bytes,
  request ownership and rollback. Use real temporary files. Cross-layer tests
  still own their RPC/transport wiring; a store round trip cannot replace them.
- **Provider and account boundaries:** `runtime/provider-registry.test.ts`,
  shared protocol suites, `runtime/provider-content.test.ts` and
  `server/chatgpt-*.test.ts` own routing, wire data, continuation scope,
  credential isolation and login/refresh races. Fake remote responses, not the
  registry, serializer, credential store or authorization boundary under test.
  Extend shared cases with inputs that distinguish policies. Reserve a
  provider-specific test for behavior that actually differs.
- **Renderer state:** `gui-state/` owns store transitions, admission/retry,
  stale stream isolation and persisted selections in Node. Its narrow harness
  supplies Storage and a URL, with no window or document. Pure renderer helpers
  remaining under `gui/*.test.ts` also run in Node.
- **Renderer interactions:** use `gui/*.test.tsx` when the real editor or
  component is necessary to reproduce a failure, such as paste racing with
  navigation, lost Undo history or a dialog intercepting the wrong input.
- **Real browser/desktop wiring:** keep `smoke/` for critical user journeys
  and behavior that needs a real browser or packaged app, including actual
  input, downloads, layout that blocks interaction and Electron/sidecar wiring.

## Running and interpreting checks

- For routine local changes, run `pnpm lint`, `pnpm typecheck`, and
  `pnpm test <path>` for affected Vitest files.
- For renderer or browser interaction changes covered by a spec, run only the
  affected spec with `pnpm test:browser <spec>`. Run `pnpm build:gui` first
  for specs serving `dist/gui`.
- Run `pnpm test:desktop-smoke`, `pnpm package`, `pnpm test:computer`,
  `pnpm test:computer:live`, or `pnpm test:computer:web` locally only when the
  user explicitly requests local acceptance. The `macos-latest` Desktop
  workflow handles packaging, Electron smoke, and native
  Computer contracts. The separate live and web Computer acceptance suites
  require macOS Accessibility and Screen Recording grants.

- `pnpm test:contracts`: Node contracts, including real filesystem, process and
  localhost integration tests. This is not a claim that every test is a unit
  test or that a remote provider accepted the request.
- `pnpm test:ui`: happy-dom component/event checks. This is not browser layout
  or packaged desktop verification.
- `pnpm test`: both disjoint Vitest projects, once per file.
- `pnpm test:browser`: full headless Chromium smoke suite, run by CI.
- `pnpm test:desktop-smoke`: serial packaged macOS Electron smoke.
  Even one Electron spec can show a window with `showInactive()` or
  `YAKITORI_TEST_BACKGROUND=1`. Leave desktop specs and their fixtures to CI
  unless the user explicitly requests local desktop acceptance. Use
  `YAKITORI_TEST_BACKGROUND=0` only for explicit foreground focus acceptance.
- `pnpm check`, `pnpm build`: aggregate local checks
  and both production bundles.

Every PR runs both Vitest lanes and Chromium. CI selects Desktop by changed
paths on PRs and always requests it on pushes to `main`. Desktop includes
the macOS-only Computer panel spec in headless Chromium.

Before fixing a failing CI test, explain the real trigger, its impact on users
and what other checks miss. If the test only checks a low-risk detail, remove
or narrow it. Never change the product just to make that test pass.

`CI required` requires every selected lane to succeed. If GitHub confirms that
no hosted Mac picked up the first job and no steps ran, CI can request one
replacement for the same open PR revision after the other lanes pass. Tests
themselves are never automatically retried. Report OS-conditional tests as
skipped on the affected OS.

Vitest gives each file a temporary home inherited by child processes, clears
provider credentials and rejects non-loopback socket connections. Account tests
use generated/fixture credentials and local endpoints. These checks do not call
paid models or establish live provider compatibility or model quality. Such a
check needs separate explicit authorization, cost bounds and result reporting.

## Comparing browser and computer runs

For an existing native session export, run
`node scripts/measure-desktop.ts session.jsonl` or pipe `session:export` JSONL
to `node scripts/measure-desktop.ts -`. The script only reads the supplied
stream. Keep the fixture, model, instructions and approval policy the same
across runs. Check the expected application state independently, including
which tab received input and how many times the form was submitted.

Compare model calls, failed and unfinished tool calls, elapsed time and final
model-visible result bytes per turn. A script with nested desktop calls counts
once for the outer result. A same-target read immediately after input may be
necessary verification. Inspect these cases before classifying them as wasted
work. Unknown metrics are `null`. Measure CDP commands and internal waits in
the browser fixture, since session exports do not include them.

## Changing coverage

Before adding or replacing a case, name the observable loss it prevents and
which boundary owns it. Use literal protocol expectations, independently made
fixtures, disk contents, terminal state or visible behavior. Distinguish fake
transports and media pages so that swapping them fails. A label change is not
proof of zoom, and retaining a draft is not proof that submission happened.

For critical replacements, temporarily break the claimed behavior and run the
focused test. Record the mutation and failed assertion in the PR, restore the
implementation, then rerun. Mutations are evidence for those specific faults,
not a coverage percentage or a substitute for review. Keep assertions outside
callbacks whose exceptions the runtime may legitimately catch; capture their
observations and assert after completion.

Coordinate races with explicit start/completion barriers. Poll observable
cross-process state with `expect.poll`, using the shared bounded timeout. Do not
use arbitrary sleeps, or a one-second mock polling default, as proof that a
process or persistence operation has finished. Release blocked fixtures in
`finally` so a useful assertion failure cannot deadlock cleanup.

When removing coverage, summarize what moves to manual review and where
each significant risk remains covered.
