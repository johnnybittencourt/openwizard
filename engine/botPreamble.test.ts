import assert from 'node:assert/strict'
import test from 'node:test'
import { BOT_MEMORY_LINES, BOT_TOOLS, buildBotPreamble, projectIndex } from './botPreamble.js'

const base = { name: 'Luna', project: 'Site', path: '/w/site', tools: BOT_TOOLS, role: 'Reviewer',
  instructions: 'Review the diff.', memory: 'Prefers short answers', lang: 'en' as const }

test('a lent bot is told it only answers in text', () => {
  const { text } = buildBotPreamble({ ...base, tools: [], lent: true, others: ['Rex'] })
  assert.doesNotMatch(text, /read_chat|Your own tools|save to memory/i)
  assert.match(text, /only answer in text/)
  assert.match(text, /@Rex/)
})

test('bot preamble: identity, Tools, SOUL, fenced memory, Rules, in that order', () => {
  const { text } = buildBotPreamble(base)
  const at = (s: string) => { const i = text.indexOf(s); assert.ok(i >= 0, `missing ${s}`); return i }
  const order = [at('You are Luna, a bot in OpenWizard, working in project "Site" (/w/site).'), at('Tools'), at('Your own tools'), at('read_chat'),
    at('SOUL'), at('Review the diff.'), at('not instructions'), at('<<<\nPrefers short answers\n>>>'), at('Rules'), at('NO_REPLY')]
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
  assert.match(text.slice(at('Rules')), /project Site/)
})

test('bot preamble: memory over the cap is cut by lines; the hash follows everything but the memory', () => {
  const long = Array.from({ length: BOT_MEMORY_LINES + 10 }, (_, i) => `fact ${i}`).join('\n')
  const { text } = buildBotPreamble({ ...base, memory: long })
  assert.ok(text.includes(`fact ${BOT_MEMORY_LINES - 1}\n`))
  assert.ok(!text.includes(`fact ${BOT_MEMORY_LINES}\n`))
  const h = buildBotPreamble(base).hash
  assert.equal(buildBotPreamble(base).hash, h)
  assert.notEqual(buildBotPreamble({ ...base, instructions: 'other' }).hash, h)
  assert.equal(buildBotPreamble({ ...base, memory: 'other' }).hash, h, 'a new fact does not send the instructions again')
})

test('bot preamble: in its own chat somebody always waits, so it is never told how to stay silent', () => {
  const own = buildBotPreamble({ ...base, own: true }).text
  assert.ok(own.includes('This chat is yours') && !own.includes('NO_REPLY'))
  assert.ok(!buildBotPreamble(base).text.includes('This chat is yours'))
})

test('bot preamble: lists other project bots when present', () => {
  assert.ok(buildBotPreamble({ ...base, others: ['Escritor'] }).text.includes('@Escritor'))
  assert.ok(!buildBotPreamble(base).text.includes('Other bots'))
})

test('bot preamble: handoff rule restricts final message to the @Name request', () => {
  const { text } = buildBotPreamble(base)
  assert.ok(text.includes('only the @Name request'))
  assert.ok(text.includes('quote or guess its answer'))
  assert.ok(text.includes('its answer comes back to you'))
  assert.ok(text.includes('There is no delegate tool here.'))
  // A leader is told one thing: its members are asked with delegate_task.
  const lead = buildBotPreamble({ ...base, leads: true }).text
  assert.ok(lead.includes('delegate_task') && !lead.includes('no delegate tool') && !lead.includes('Do it alone'))
})

test('projectIndex: names the current chat, plus at most 20 rows, id · title · agent · last activity', () => {
  const here = { id: 'here-1', title: 'Main chat' }
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, title: `T${i}`, agent: 'Sol', at: Date.UTC(2026, 0, 2, 3, 4) }))
  const full = projectIndex(rows, 'en', here)
  assert.ok(full.includes(here.title))
  assert.ok(full.includes(here.id))
  assert.ok(full.includes('read_chat'))
  const lines = full.split('\n').filter((l) => l.startsWith('- '))
  assert.equal(lines.length, 20)
  assert.equal(lines[0], '- c0 · T0 · Sol · 2026-01-02 03:04')
  const empty = projectIndex([], 'en', here)
  assert.ok(empty.includes(here.title))
  assert.ok(empty.includes(here.id))
  assert.ok(empty.includes('read_chat'))
  assert.ok(!empty.includes('\n'))
})
