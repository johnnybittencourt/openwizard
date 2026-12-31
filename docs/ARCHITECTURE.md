# Architecture

This page is for people who want to change OpenWizard. It explains how the parts fit together and which rules are easy to break by accident. It does not list every file: the code does that better.

OpenWizard has no model of its own. It runs the AI command line tools you already have (or calls an API), keeps the conversation, and shows the work. Everything runs on your computer or on a server you own.

## The pieces

```text
 desktop/  Electron shell: window, updates, built-in browser
    | starts as a child process (stdin + IPC)
    v
 engine/   Node process: HTTP API, SQLite, queue, AI processes
    ^  |                          |
    |  | commands (POST)          | stdio, HTTP
    |  | events (SSE)             v
 ui/       React app           AI tools and APIs
```

- **`engine/`** is the product. It owns the database, decides what runs, starts the AIs and serves both the API and the built UI. It does not need the desktop app: `openwizard serve` (`engine/cli.ts`) runs the same engine on a server. `engine/engine.ts` wires the parts together.
- **`ui/`** is a React app that talks to the engine only over HTTP. It imports nothing from `engine/`. The same UI runs in the desktop window, in a browser and on a paired phone.
- **`desktop/`** is a thin Electron shell in CommonJS. It finds a port, creates a random token, starts the engine and opens a window on it. It also holds what a web page cannot do: updates, the system keychain and the built-in browser.
- **`shared/`** is code used by both sides: the wire types (`shared/views.ts`), the translations, the settings definitions and pure chat logic. It must run in a browser, so it cannot import Node modules, `engine/` or `ui/`.
- **`relay/`** connects two computers that cannot reach each other directly. It passes encrypted frames and cannot read them. `worker.js` is a Cloudflare Worker you deploy yourself; `dev.ts` speaks the same protocol for tests and for sharing on a local network. The project does not host a relay. See the [relay guide](../relay/README.md).

`tsc` compiles the engine, the shared code and the tests to `dist/`. Vite builds the UI to `dist/ui`.

## How a message travels

1. **The UI sends a command.** The composer posts `{ id, type: 'message.send', payload }` to `/api/commands`. The UI creates the id, so it can safely send the same command again after a dropped connection.
2. **The store commits it.** `engine/store.ts` validates the command and, in one SQLite transaction, writes the message, its delivery (the queue entry), the events and a receipt. The same id with the same content returns the same receipt. A refusal is a receipt too.
3. **The scheduler picks it.** After the commit, `engine/scheduler.ts` looks at each **lane**, which is one agent in one conversation. A lane runs one turn at a time. The scheduler also knows about usage limits, fallbacks and messages on hold. When a delivery can run, it writes an **effect**: a database row that says "start this turn".
4. **The runtime runs the effect.** `engine/runtime.ts` opens or resumes the AI session, takes a restore point of the folder and builds the input. A resumed session gets only what it has not seen. A new one also gets the most recent messages, whole, up to a size limit (`engine/handoff.ts`). The runtime records the send **before** it writes to the AI.
5. **The adapter translates.** Each AI has an adapter in `engine/providers/` that turns its own protocol into the same small set of `ProviderEvent`s: text, tool, request, usage, end and so on.
6. **The runtime stores what came back.** Each event becomes a database fact and an engine event. Text is grouped for a moment before it is stored, and secrets are removed from it.
7. **The UI hears it.** `/api/events` is a server-sent event stream that reads the events table, so live events and a replay after a reconnect come from the same place. A pure reducer (`shared/chat/reduce.ts`) applies them. Text is drawn at most once per animation frame.

When the UI opens a conversation it loads a snapshot and keeps the events that arrive meanwhile. The reducer skips those the snapshot already includes. If the UI is too far behind, the stream sends `reset` and the UI loads everything again.

**Approvals** follow the same path. An AI asks for permission, the engine stores an `attention` row, the UI shows a card, and the answer comes back as a command.

**Messages sent while an AI is working** can wait in the queue or steer the current turn. What steering means depends on the AI: some take new input in the middle of a turn, some only while a tool is running, and for the rest the engine stops the turn and starts another with the new message.

### When something breaks

The hard question is whether a message reached the AI, because sending it twice can repeat real work. The record written in step 4 answers it (`engine/recovery.ts`):

| What the engine knows | What it does |
|---|---|
| The message was never sent | Puts it back in the queue |
| It was sent, but the AI never confirmed | Marks it uncertain and lets the person decide |
| The AI confirmed it | Continues the same session, within a retry limit |
| It was confirmed, but the session cannot be resumed | Repeats it at most once, and never if the turn already acted on something |

The same rules apply when an AI process dies and when the engine starts after a crash. A separate small process (the reaper) ends the AI processes if the engine disappears. Only one engine can use a data folder at a time.

## AI adapters

The registry is `engine/providers/index.ts`.

- **Own adapter:** Claude Code, Codex, OpenCode, and any API compatible with OpenAI's.
- **Shared adapter (`acp.ts`), over the Agent Client Protocol:** Gemini, Cursor, Copilot, Grok, Kiro, Antigravity, Qwen, Goose, Auggie and Droid.

Each adapter declares its **capabilities** (`caps`): whether it can resume, steer, ask for approval, plan and more. Use these to decide behavior instead of checking the AI's name. `caps.verified` is true only for adapters checked against the real tool. Keep it honest: today only Claude Code, Codex, OpenCode, Gemini and Antigravity are.

An adapter only translates. Queueing, retries, storage and permissions belong to the engine.

The app also gives the AIs its own tools (read a file open in the panel, use the built-in browser, delegate a task) through an MCP server in the engine. Those tools call the same local API, with a token that belongs to that agent in that conversation.

## Where data lives

There are two folders by default:

| Folder | Contents |
|---|---|
| Data folder: `%LOCALAPPDATA%\openwizard-next` on Windows, `~/Library/Application Support/openwizard-next` on macOS, `$XDG_DATA_HOME/openwizard-next` or `~/.local/share/openwizard-next` on Linux | `engine.db`, attachments, restore points for folders without Git, indexes, keys and connector secrets, the desktop shell's profile |
| `~/openwizard-next` | Folders of chats without a project, notes, worktrees, extra AI accounts |

Setting `OPENWIZARD_HOME` puts both in one folder. Always set it during development.

- **`engine.db`** is SQLite and the source of truth for conversations. Tables hold the current state; the `events` table feeds the UI.
- **Notes** are Markdown files, and the files are the source of truth. The SQLite files next to them are indexes and history.
- **Project chats** run in the project's own folder, or in a worktree if you choose one.
- **Restore points** are Git commits under the hidden ref `refs/openwizard/cp/<conversation>`. They use a temporary index, so your branch, staging area and history stay as they were. Likely secrets that Git does not track yet and very large files are left out. If a restore point is too slow or fails, the turn runs without it.
- **AI logins** stay with each AI's own tool.
- **Settings** of the engine are in the database. Preferences of one device, such as the theme, are in that browser's local storage.

Backups leave secrets out. Restoring one never gives access back to a person or device that was removed.

## Security boundaries

The engine can run commands on your computer, so every request must prove who sent it. There are four kinds of caller:

| Caller | How it is identified | What it can do |
|---|---|---|
| Owner's app | Random token, new at each start of the desktop app | Everything |
| Owner's paired device | Cookie, plus a header on every write | Almost everything; a few actions need the owner's own app |
| Agent (the app's tools) | Token tied to one conversation and one agent | Only the routes listed in `engine/agentGate.ts` |
| Guest | Their own session for one shared project | Only what the share allows: view, chat, team, run |

By default the engine listens only on `127.0.0.1`. `openwizard serve` can listen on other addresses, and then you should put HTTPS in front of it ([server guide](user/remote-server.md)). The engine also refuses unknown `Host` names and requests from other sites.

A few routes have no normal session because they do their own check: pairing, joining a share, links between shared computers, webhooks and the connector sign-in return.

**Sharing** covers one project, not the whole app. What a guest receives is filtered in `engine/shareApi.ts`: no local paths, costs or settings. If a guest without the `run` permission writes to one of the owner's AIs, the message waits for the owner. When a guest starts a turn, the AI must ask before acting, the owner answers, and the owner's connectors are not available.

A guest can also **lend an AI**. It runs on the guest's computer with the guest's login and only sends its answer back. It gets no tools.

**Through the relay**, both computers connect outwards and encrypt everything between them. The host then replays each request to its own engine as that guest, so the same checks apply. The relay is transport, not a permission system.

**In the desktop app**, every window is sandboxed. `desktop/access.cjs` lists which page (local, paired server or shared project) may call each shell function. A channel that is not listed cannot be registered.

Two limits to know: other programs running as the same user are outside this protection, and on a server without a system keychain, stored secrets rely on file permissions. To report a problem, see [SECURITY.md](../SECURITY.md).

## Rules that are easy to break

**Engine**
- A database transaction is synchronous and cannot be nested. Never wait for a process or the network inside one. Write an effect and let the runtime do the work.
- Do not write to an AI before the send is recorded, and do not send again when you are not sure it arrived.
- An AI process that exits did not necessarily finish its turn. Only an `end` event says so.
- Migrations are only added at the end, never edited. The same goes for the saved databases in `engine/fixtures`, which prove that old data still opens.
- If the shape of a stored event changes, old events need an upcaster in `engine/db.ts`.
- Run Git through `engine/gitexec.ts`. A repository can name programs for Git to run; this is where hooks are turned off and unknown filters are blocked.
- Start AI tools with the cleaned environment from `engine/procs.ts`. It removes provider API keys on purpose, so the subscription login is used.

**Access**
- New routes are closed to agents and guests until you open them. That is intended. Decide for each caller, and test the refusal.
- New event types also reach the guest filter. Check what they reveal.
- A change to the relay's limits or protocol must be made in both `relay/worker.js` and `shared/relay.ts`.

**UI**
- Text arrives many times per second. `useConv` redraws on every piece; use `useConvMeta` or `useStore` when you do not need the messages.
- Every visible text exists in Portuguese and English in `shared/i18n`, including text the engine writes. Portuguese is the source and the types require the English one.
- The app's name and links come from `shared/brand.json`.
- A new setting must be read somewhere. A test fails if it is not.

## Where to start

You need Node.js 24 or newer.

```bash
npm ci --ignore-scripts
OPENWIZARD_HOME=./.openwizard-dev npm run dev
```

This starts the engine and the UI with reload. Open the address with `#token=` that it prints. The example is for a POSIX shell; in others, set the variable first. For the desktop shell, see [CONTRIBUTING.md](../CONTRIBUTING.md).

To learn the code, follow one message: `ui/src/store.ts`, `engine/store.ts`, `engine/scheduler.ts`, `engine/runtime.ts`, then one adapter. The types they share are in `engine/model.ts` and `shared/views.ts`.

| You want to | Start at |
|---|---|
| Change a screen | `ui/src/`, with its texts in `shared/i18n/` |
| Add an action | The `Command` type in `engine/model.ts`, then its validation and handler in `engine/store.ts` |
| Add something the UI must hear about | The event types in `shared/views.ts`, then the reducer |
| Add or fix an AI | `engine/providers/`, with a recording of the real tool |
| Give the AIs a new tool | `engine/agentTools.ts` and `engine/mcpTools.ts`, then `engine/agentGate.ts` |

Tests do not call real AIs. Fake tools replay recorded sessions, and the test kit can stop the engine at exact points to check recovery. Add a test that fails without your change. [TESTING.md](TESTING.md) explains the suites, and [DECISIONS.md](DECISIONS.md) keeps the reasons behind older choices (both in Portuguese).
