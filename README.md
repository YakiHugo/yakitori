# Yakitori

Yakitori is a from-scratch learning project for building a local coding-agent
harness and GUI. The current priority is a solid single-Mate coding agent.
Persistent-memory Mates collaborating in shared task Rooms are the later
product direction, not an implemented capability.

The goal is to understand the runtime and product boundaries behind modern
coding agents by implementing them directly, one reviewable module at a time.
Yakitori learns from public references but does not wrap or depend on an
existing agent framework.

## Goals

- Build a local coding-agent harness from first principles.
- Give each Mate a durable identity, versioned profile, governed memory, and
  inspectable history across Tasks.
- Let several Mates eventually work on the same Task concurrently, publish
  findings to one Room, and use structured mentions to request attention.
- Keep shared Messages distinct from per-recipient Deliveries and from each
  Mate's private execution Session.
- Keep the core responsible for structured execution, tools, permissions,
  persistence, and honest recovery.
- Build a GUI task workbench for discussion, Mate activity, terminal, diff,
  approvals, artifacts, worktrees, and memory provenance.
- Record coarse, truthful facts sufficient for debugging, repair, and
  evaluation without persisting every runtime transition.
- Keep each module small enough to understand and replace.

## Product Direction

The target shape is:

```text
Codex-style coding task workbench
+ persistent Mates and governed memory
+ shared Room collaboration and structured @mentions
+ one inspectable execution lane per Mate Assignment
```

## Local Run

Yakitori requires Node.js 24 or newer and uses pnpm 11.7.0.

Install dependencies:

```sh
pnpm install
```

Run the desktop app in production style. This builds the GUI and desktop
bundle, spawns the bundled server as a sidecar, and serves the GUI same-origin:

```sh
pnpm start
```

Run desktop development with Vite HMR for renderer changes. Restart the command
to load server changes:

```sh
pnpm dev
```

Run the server and GUI in a browser instead:

```sh
pnpm dev:web
```

- GUI: `http://127.0.0.1:5173?api=http://127.0.0.1:4141`
- Default API: `http://127.0.0.1:4141`
- The Vite dev server has no API proxy. The `api` query parameter, or the
  remembered `yakitori.apiBase`, points the GUI at the server.
- When `dist/gui` exists, the server also serves the built GUI. After
  `pnpm build:gui`, open `http://127.0.0.1:4141` directly.

### Inspect RPC traffic

Open **Settings → RPC traffic** to inspect request timings, server pushes,
and queue pressure. Expand a method to compare its response time with the
time spent waiting for dispatch. The chart shows the last minute or five
minutes in five-second intervals. The first and last intervals can be partial.
The dashboard refreshes only while visible and can be paused.

**Copy for AI** copies a compact JSON report to the clipboard. It includes
totals, recent activity, and the leading contributors to traffic, latency,
queueing and errors. It sends nothing to a model. For repeatable queries from
the repository, use the command at the bottom of the panel. It includes the
current local port, which can change between desktop launches.

- `pnpm rpc:stats` prints a table for the web development server.
- `pnpm --silent rpc:stats http://127.0.0.1:4142 --summary` prints the same
  report format for the desktop development server.
- `pnpm --silent rpc:stats --json` prints the full snapshot with all methods,
  time intervals, and process gauges.

Totals cover all clients since server startup and reset on restart. Reading
`server/diagnostics` does not count towards RPC traffic, latency or concurrency.
Normal heartbeats and connection handshakes, including a new CLI connection,
do count. Bytes measure UTF-8 JSON before WebSocket framing and compression.
Latency covers server receipt through reply encoding, including queue wait.
The approximate P95 uses all completed responses. Errors include overload
rejections. Discarded requests lost their connection before dispatch. Server
pushes count each recipient separately. Counters retain no message text,
request IDs or session IDs.

### Environment variables

Both `pnpm dev:server` and the desktop shell load a gitignored `.env` from the
checkout root. Copy `.env.example` to `.env` and fill in only the provider
credentials you explicitly bind to an account; real process environment
variables always override the file. Keys in the environment do not create
accounts. Add accounts in Settings → Providers → Accounts, then choose a model
in the composer. An empty installation starts with account setup available.

| Name | Purpose |
| --- | --- |
| `YAKITORI_HOME` | Unified user data root for config, credentials, sessions, and managed engines (default `~/.yakitori`) |
| `YAKITORI_WORKSPACE` | Canonical workspace root (default `process.cwd()`) |
| `YAKITORI_GUI_DIR` | Static GUI directory served by the server (default `./dist/gui` when present) |
| `YAKITORI_ASSET_BASE_URL` | Optional externally accessible asset route base, including any deployment path prefix |
| `YAKITORI_MATE_ID` | Explicit active Mate when multiple exist |
| `YAKITORI_PROVIDER` | Optional initial model namespace or saved account ID; `faux` enables the scripted development transport |
| `YAKITORI_FAUX_SCENARIO` | Faux scenario: `text`, `file`, `command`, or `error` |
| `YAKITORI_MODEL` | Initial model ID, used with `YAKITORI_PROVIDER` after accounts are configured |
| `OPENAI_API_KEY` | Available to accounts explicitly using this environment variable |
| `ANTHROPIC_API_KEY` | Available to accounts explicitly using this environment variable |
| `XAI_API_KEY` | Available to accounts explicitly using this environment variable |
| `GROK_CREDENTIALS` | Grok CLI credentials file (default `~/.grok/auth.json`) |
| `KIMI_API_KEY` | Available to Kimi Code accounts explicitly using this environment variable |
| `EXA_API_KEY` | Optional Exa credential for `web_search` |
| `PARALLEL_API_KEY` / `TAVILY_API_KEY` | Optional search credentials when enabled in Runtime settings |
| `HOST` / `PORT` | Server listen address (default `127.0.0.1:4141`) |

Shell commands inherit the complete user environment by default. Optional
Codex-style filtering is configured in `~/.yakitori/config.toml`:

```toml
[shell_environment_policy]
inherit = "core"                  # all (default) | core | none
ignore_default_excludes = false   # drop *KEY* / *SECRET* / *TOKEN*
exclude = ["ACME_*", "CI_*"]
include_only = ["PATH", "HOME", "MY_FLAG"]

[shell_environment_policy.set]
MY_FLAG = "1"
```

To connect a network model, add an account with a saved key, one named
environment variable, or the explicit subscription sign-in/import flow. A
missing credential requires reconnecting that account. There is no fallback
between saved keys, environment variables, and CLI login files. Existing CLI
credentials are used only after the user connects them from Accounts.

For a scripted command flow that runs immediately with host authority:

```sh
YAKITORI_PROVIDER=faux YAKITORI_FAUX_SCENARIO=command pnpm dev:web
```

The model picker lists model identities across connected accounts. The host
chooses an eligible account before creating a Turn and retains that account for
its requests and retries. Account-local deployment aliases are equivalent only
when their model configuration explicitly declares the same identity. External
engines own their execution loop and context.

Open **Settings → Engines** to find local engines. Yakitori checks
known names on PATH without running candidates, installing packages or saving
settings. Use **Rescan** after installing an engine or changing your login
shell's PATH.

Each product has one **Connect** action. Yakitori checks the direct interface
first and tries an installed ACP fallback only if the direct handshake fails.
Only the verified command is saved. A failed turn, login or configuration
write never sends your message through a second engine.

| Engine | Preferred connection | ACP fallback |
| --- | --- | --- |
| Codex | `codex app-server` | `codex-acp` |
| OpenCode | `opencode serve` on authenticated loopback | `opencode acp` |
| Claude Code | `claude` with bidirectional stream JSON | `claude-agent-acp` |
| Pi | `pi --mode rpc` | `pi-acp` |

Use **Update connection** on an existing standard ACP entry to verify the
direct CLI. New conversations and favorites then use the direct connection.
Existing sessions keep their original engine and remain accessible under
**Previous connections**. Custom arguments and environments can select
different accounts or policies and remain independent.

The external CLI owns the tools and its permission policy. Yakitori forwards
supported approvals for one-time decisions. Pi only asks for confirmation
when a Pi extension requests it. These direct connections support text,
streaming, model selection, interruption and continuing local conversations.
OpenCode also imports session history. Its HTTP adapter checks the 1.x API
and requires password authentication. Tested locally with OpenCode 1.15.10,
Claude Code 2.1.318 and Pi 1.11.0.

**Codex** connects directly to `codex app-server` over stdio.
Sign in using the Codex CLI first. Connect verifies the protocol only. The CLI
owns its configuration, sandbox, tools and threads. Use **Session history** to
open an existing thread. On a completed reply, **Fork from here** starts a new
conversation through that turn. **Start a side chat from here** uses the same
cutoff when you send the first side message. Both leave the original thread
and the workspace files intact. This requires `thread/turns/list` and bounded
`thread/fork` support (tested with Codex CLI 0.163.0). Yakitori verifies the
new history before binding it. An unverified fork can remain in Codex history.

Keep existing ACP entries under their original IDs. Direct connections
use a separate ID. For a custom executable, add a user configuration entry
like the following in `~/.yakitori/config.toml`.

```toml
[engines.codex-app-server]
protocol = "codex-app-server"
label = "Codex"
command = "codex"
args = ["app-server"]
```

The other direct protocol values are `opencode-http`, `claude-stream-json`
and `pi-rpc`. Omit `args` to use the default command arguments.
Entries without `protocol` use ACP. Antigravity, Cursor, Gemini CLI and Grok
Build expose ACP directly through `agy acp`, `cursor-agent acp`, `gemini --acp`
and `grok agent stdio`. Use **Add manually** for additional ACP commands.

**Browse ACP Registry** fetches the public index on demand. For these seven
engines, **Install and verify** installs a private copy under `acp-engines/`
beside your user configuration. Cursor uses the standalone Cursor CLI, not the
editor or an unrelated `agent` command. Binary downloads are SHA-256 checked;
the npm-based entries require Node.js and npm on PATH and install exact versions
without lifecycle scripts. Other registry entries link to manual instructions.
Verification runs third-party code with a temporary home, not a security sandbox.
It does not save an engine configuration or start a conversation.

Use **Check for updates** in the registry to compare managed versions. Disable
the corresponding engine before updating. A failed ACP check leaves the previous
copy in place. To uninstall, first remove any configuration using the managed
copy. System installations and accounts are never uninstalled by Yakitori.

For example, check the displayed path and click **Connect** next to Antigravity.
This runs the command and saves its absolute path only after an ACP v1 handshake.
That check does not verify sign-in. Use **Sign in with Google** if needed, then
select Antigravity in the new-session picker. Disabling an engine or changing its
executable, arguments or environment disconnects its live sessions. Their
observed history remains available.

This account model intentionally replaces automatic provider registration.
Older configurations that relied on environment detection or a provider's name
must be recreated with an explicit service and authentication source.

Never commit API key values. `pnpm test` and `pnpm check` never require network
access or credentials.

### Web search

Native sessions use Exa by default, with `EXA_API_KEY` if set. In **Settings →
Runtime → Web search**, choose **Keyless · Exa → Parallel → Tavily** to use
the three public services without sending keys. The equivalent user setting
in `~/.yakitori/config.toml` is

```toml
[plugins.web_search]
providers = ["exa", "parallel", "tavily"]
use_environment_keys = false
```

Order matters. A timeout, network failure, service error or rate limit can send
the same query to the next selected provider. Cancellation and denied access
stop the search. Searches share a 25-second budget across all attempts and
respect provider cooldowns. Projects cannot change this list.

With an explicit list, environment keys are off unless you enable them.
Keys can incur charges. To use your local Claude Code login, add `claude`
to the list. This starts `claude mcp serve` in an empty directory and calls
only `WebSearch`. It consumes Claude usage independently of the API key
setting. External engines manage their own searches.

### Optional X search

Connect a Grok CLI subscription under Settings → Providers, then select the
account and search model in Settings → Runtime and enable **X search**. It is
off by default. You can also use the account ID from `[model_providers]` in
your user configuration (`~/.yakitori/config.toml`):

```toml
[plugins.x_search]
enabled = true
account_id = "account_example"
model = "grok-4.7"
```

Changes apply at the next model step in native sessions and subagents with
tools enabled, without a separate approval prompt for each search.
Any such model can use `x_search` to find public posts or read an X thread.
Each search sends the query and optional handle and date filters to Grok.
Yakitori returns a summary with post links and records reported token usage
separately. If the selected CLI login expires or changes accounts, search
becomes unavailable. There is no API key fallback. Searches may consume
subscription credits or incur extra charges.

## Verification and Development Commands

Run the full local check:

```sh
pnpm check
```

Recommended before delivery:

```sh
pnpm format
pnpm check
pnpm build
```

Other useful commands:

```sh
pnpm dev:gui
pnpm dev:server
pnpm typecheck
pnpm test
pnpm test:watch
pnpm lint
pnpm build:desktop
pnpm package
```

The build writes the GUI to `dist/gui`, and the Electron main bundle plus
sidecar server entry to `dist/desktop`. `pnpm package` produces an unsigned, unnotarized,
unpacked app under `release/`.

### Installing the app

Installation targets Apple Silicon macOS 14+ and requires Xcode Command Line
Tools for local builds. If the local signing identity is missing, run
`pnpm setup:computer-signing` once to create it in your Keychain.

For the first installation, package the app and copy it to `/Applications`:

```sh
pnpm package
ditto release/mac-arm64/Yakitori.app /Applications/Yakitori.app
```

Packaging restores native modules for ordinary Node development and tests
afterward.

### Updating

The installed app checks `main` on GitHub automatically and through **Check
for Updates…** in the app menu. When `main` differs from the installed build,
the update control in the sidebar fetches and builds it in a dedicated cached
checkout under `~/Library/Caches/Yakitori/main-build/repo`, so edits and
branches in your development checkout never enter the installed app, and
dependency and build caches persist between updates. The update keeps the
installed signing identity of the native helpers so their macOS privacy
permissions remain valid, and replaces the app after Yakitori quits. Build
output is logged to `local-build.log` in the app's user data directory. Test
unpushed changes with `pnpm package` or the development servers instead.

Yakitori checks the official `@openai/codex` release metadata at runtime for
connected Codex accounts. New models can appear without reinstalling the app.
Use `pnpm codex:sync` to update the bundled fallback for offline startup.

## Export a session

Export the current visible history of a native session from a read-only SQLite snapshot. Forks include their inherited prefix. The command writes to standard output and can run while Yakitori is open.

```sh
pnpm session:export --database ~/.yakitori/sessions/sessions.sqlite --session "$SESSION_ID" --format markdown
```

Use `--format jsonl` for one complete stored event per line. Attachment references point to the adjacent `files/` directory.
