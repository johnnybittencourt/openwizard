// The project carries only its own brand: no other product's name, link or code credit in tracked files, and none
// of our own earlier names. legal/ is the one place third-party notices must live (their licenses require them).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const self = 'tests/brand.test.ts'
// Other products' names must not appear in ours. Provider names (Claude, Codex, Gemini…) are fine: they say who the app talks to.
const FOREIGN = /t3 ?code|t3\.codes|pingdotgg|\borca\b|stablyai/i
const SKIP = /^(legal\/|package-lock\.json$)|\.(png|jpe?g|ico|icns|woff2?|ttf)$/

test('tracked files carry no other product name and none of our earlier names', (t) => {
  const r = spawnSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
  if (r.status !== 0) return t.skip('git not available')
  const hits = r.stdout.split('\n').filter((f) => f && f !== self && !SKIP.test(f)).flatMap((f) => {
    let text: string
    try {
      text = fs.readFileSync(path.join(root, f), 'utf8')
    } catch {
      return [] // listed but gone (deleted, not yet staged)
    }
    return text.split('\n').flatMap((line, i) => (FOREIGN.test(line) ? [`${f}:${i + 1}: ${line.trim().slice(0, 120)}`] : []))
  })
  assert.deepEqual(hits, [])
})
