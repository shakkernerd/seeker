# Seeker

**A place for the questions your agents need you to answer.**

Seeker brings an agent manager's question into a small, durable conversation. Read the proposal, ask for context, add a condition, or give an answer. The reply stays attached to the original manager and the exact decision you saw, even across a restart.

Seeker carries the conversation. Your existing agent host continues to own the work and its permissions.

## Try it locally

Install [Bun 1.4.2](https://bun.sh/docs/installation), then:

```sh
git clone https://github.com/shakkernerd/seeker.git
cd seeker
bun install --frozen-lockfile
bun run build
bun dist/cli.js demo
```

Open the localhost address printed in the terminal. Copy the access key from the named file into the sign-in screen. Try asking “Why is that needed?”, then answer the sample question with a condition.

The demo is clearly labelled and uses a deterministic host fixture. It changes no repository, contacts no messaging provider, and keeps its own data directory. For an empty inbox, run `bun dist/cli.js start`. Both commands retain their exchanges when you stop them with Ctrl+C.

## A conversation you can trust

- **Enough context to decide.** Each question shows its target, effect, scope, conditions, and actual alternatives.
- **Room to discuss.** Ask a question or reply naturally. A request for context does not approve an action.
- **Honest progress.** See whether your response is recorded, waiting for the manager, received, or handled.
- **Recoverable answers.** Pending exchanges survive interruption. Changed proposals retire old choices; later corrections and stops remain visible.
- **Quiet by default.** One prompt per decision, with no recurring reminders.

The local channel is available immediately. [Codex Desktop setup](docs/codex.md) and [Codex CLI setup](docs/codex-cli.md) connect existing managers and return replies to those same native tasks. They share one project MCP entry. [Telegram setup](docs/telegram.md) adds an optional private conversation with a deliberately paired owner. After resolving a Telegram polling conflict, run [`seeker telegram recover`](docs/telegram.md#recover-a-stopped-receiver) to resume the paired receiver in place. The local demo uses its labelled fixture; live connections are configured separately.

## Background results

[Background event return](docs/events.md) lets an existing native task arm a durable wait in one call, end its turn, and be woken with the job's result, or watch another task and be woken when that task's turn ends. The existing owner signals through a private per-wait key that Seeker prepares; Seeker retains the result and delivery evidence without executing the job, and clears settled waits itself. Machine events are separate from human decisions and do not grant conversation-manager access.

## Task reports

[Task channels](docs/events.md#task-channels) carry repeated manager/lead reports through the same durable event queue. Each receiver grants one named native peer until an explicit deadline. Reciprocal grants establish the return path without model polling; messages deduplicate, and explicit revocation or cleanup closes the grant. Native caller identity supplies provenance. Machine reports never become human approvals.

## Use and extend

[Local setup and recovery](docs/local.md) covers authentication, data, startup, and operating limits. [Architecture](docs/architecture.md) explains the component boundaries. [Adapter contracts](docs/adapters.md) describes authenticated origin, reply correlation, and receipts. [Development and packaging](docs/development.md) covers verification and the installable tarball.

Seeker runs as one Bun service with one local SQLite store. It listens on loopback and uses grammY for its optional Telegram adapter. Desktop delivery is one native notification sent through the registered connector, with no model turn of its own; existing managers continue to own project work and its permissions.

MIT licensed.

Install a built local package into one private `~/.seeker` home using the [installation and migration guide](docs/installation.md). Stable commands, explicit upgrades, native event setup and macOS login/crash supervision preserve the existing store and registrations. Use [`seeker service status`](docs/installation.md#reading-service-status) to check Desktop, standalone CLI and Telegram independently of process health.
