// Records one real CLI session for the fake provider, sanitized, into engine/providers/recordings/<cli>-<scenario>.jsonl.
// Usage: npm run build && npm run record -- <cli> <scenario> [--dry]
//   --dry prints the argv the scenario would run and exits: nothing spawned, nothing spent.
// Runs the installed CLI in an empty temp folder with the owner's own login. Spends a few tokens at most.
// Scenarios live in scripts/record/<cli>.mjs; shared helpers in scripts/record/common.mjs.
import { save } from './record/common.mjs'

const CLIS = ['claude', 'codex', 'opencode', 'gemini', 'antigravity']
const [cli, scenario] = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const all = Object.fromEntries(await Promise.all(CLIS.map(async (c) => [c, (await import(`./record/${c}.mjs`)).scenarios])))
const run = all[cli]?.[scenario]
if (!run) {
  console.error(`Uso: npm run record -- <cli> <cenário> [--dry]\n${CLIS.map((c) => `  ${c}: ${Object.keys(all[c]).join(', ') || '(nenhum)'}`).join('\n')}`)
  process.exit(2)
}
await save(cli, scenario, await run())
