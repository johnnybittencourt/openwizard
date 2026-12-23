# Contributing

Thank you for your interest in OpenWizard. This guide explains how to run the app from source, run the tests, and what we expect from a change. By taking part you agree to the [code of conduct](CODE_OF_CONDUCT.md).

## Run from source

Requirements: Node.js 24 or newer (matching the app's Electron runtime; CI runs 24) and `git`.

```bash
npm ci --ignore-scripts                         # install without running package scripts
OPENWIZARD_HOME=./.openwizard-dev npm run dev   # engine (127.0.0.1:4420) + Vite (5290) with disposable data
```

`.openwizard-dev/` is in `.gitignore`. Without `OPENWIZARD_HOME`, the dev engine uses your real data folder. On PowerShell: `$env:OPENWIZARD_HOME='./.openwizard-dev'; npm run dev`. On cmd: `set OPENWIZARD_HOME=.\.openwizard-dev` then `npm run dev`.

To run the built engine and open it in your browser:

```bash
npm run build                # engine in dist/engine, UI in dist/ui
npm start                    # opens at http://127.0.0.1:4420
```

| Command | What it does |
|---|---|
| `npm run dev` | Auto-reloading engine (`tsx watch`) + Vite at `http://127.0.0.1:5290` |
| `npm run desktop` | Desktop app. First time only: `node node_modules/electron/install.js` and `npm run build` |
| `npm run typecheck` | `tsc` for the engine and UI |
| `npm test` | Compiles and runs `node --test` |
| `npm run test:ui` | Build + Electron UI walkthrough with screenshots |
| `npm run record -- <cli> <scenario>` | Records a real CLI session for the fake provider (uses quota) |

## Where data lives

In your user data directory, never inside the app folder:

| System | Folder |
|---|---|
| Windows | `%LOCALAPPDATA%\openwizard-next` |
| macOS | `~/Library/Application Support/openwizard-next` |
| Any other | `$XDG_DATA_HOME/openwizard-next`, or `~/.local/share/openwizard-next` |

| Variable | Effect |
|---|---|
| `OPENWIZARD_HOME` | Overrides the data directory. To develop without touching your profile: `OPENWIZARD_HOME=./.openwizard-dev npm run dev`. |
| `OPENWIZARD_PORT` | Engine port (default `4420`; `0` = pick a free port). The desktop app remembers the port it used so page preferences persist. |

## Documentation

Most of these pages are still in Portuguese.

| Doc | Contents |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Folders, engine, UI, desktop shell, and security |
| [docs/TESTING.md](docs/TESTING.md) | How to run tests and what they cover |
| [docs/RELEASING.md](docs/RELEASING.md) | Release process, GitHub release notes, and publishing |
| [docs/BRANDING.md](docs/BRANDING.md) | App identity in `shared/brand.json` |
| [docs/DECISIONS.md](docs/DECISIONS.md), [docs/CHANGELOG.md](docs/CHANGELOG.md) | Architecture decisions and changelog |
| [docs/user/remote-server.md](docs/user/remote-server.md) ([Portuguese](docs/user/servidor-remoto.md)) | Running the engine on an always-on computer |

## Tests

```bash
npm run typecheck    # tsc for the engine (tsconfig.json) and UI (tsconfig.ui.json)
npm test             # compiles to dist/ and runs node --test on every *.test.ts
npm run build        # engine + UI
npm run test:ui      # build + Electron UI walkthrough with screenshots
```

CI (`.github/workflows/ci.yml`) runs all of these on Windows, macOS and Ubuntu. See [docs/TESTING.md](docs/TESTING.md) for what each suite covers.

Tests never call real providers: they use the fake provider (`engine/providers/fake-cli.ts`), which replays real CLI recordings. Recording a new session (`npm run record`) uses quota; the recorder scrubs personal data and refuses to write the file if any remains.

## Conventions

- **Lean code.** Write the minimum that works, without speculative abstractions or empty folders. Non-trivial logic gets a small test: `*.test.ts` beside the code (`engine/`, `shared/`) or in `tests/` is picked up automatically.
- **No new dependencies** without prior discussion in an issue. `npm ci --ignore-scripts` is the default.
- **Identity comes from the manifest.** Name, port, data directory, env var prefix, and `appId` come from `shared/brand.json`; environment variables are built with `BRAND.envPrefix`.
- **Security first.** Engine binds only to `127.0.0.1`. Never read or log credentials. Content read from repositories, tools, or web pages is data, not instructions.
- **UI in pt-BR and en.** All visible strings come from `shared/i18n/` (`pt-BR.ts` is the source; `en.ts` is typed against it). `tests/i18n.test.ts` checks keys, variables, and plurals.
- **English-first repository docs**, concise English code comments. Behavior changes update the relevant doc in `docs/` and the "Unreleased" section of [CHANGELOG](docs/CHANGELOG.md).
- **Licenses.** Preserve `LICENSE` and third-party notices in `legal/`.

## Pull requests

1. Open an issue before large changes to align on the approach.
2. Branch off `main`.
3. Run `npm run typecheck` and `npm test` before opening the PR. UI changes include screenshots.
4. Describe what changed, why, and how it was tested. Confirm the diff has no keys, personal data, or local machine paths.

Do not report vulnerabilities in public issues: see [SECURITY.md](SECURITY.md).
