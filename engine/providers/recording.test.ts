import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { ProviderId } from '../model.js'
import { TESTED } from './index.js'
import { fixedNumber, leaks, parseRecording, resanitize, sanitize, type SanitizeCtx } from './recording.js'

const ctx: SanitizeCtx = { home: 'C:\\Users\\jane.doe', user: 'jane.doe', host: 'JANE-PC' }
const s = (x: string) => sanitize(x, ctx)

test('sanitize: home path in every slash style', () => {
  assert.equal(s('C:\\Users\\jane.doe\\proj'), '<home>\\proj')
  assert.equal(s('c:/Users/jane.doe/proj'), '<home>/proj')
  assert.equal(s('/c/Users/jane.doe/proj'), '<home>/proj')
  assert.equal(s('file:///c%3A/Users/jane.doe/x'), 'file:///<home>/x')
  assert.equal(s('C%3A%5CUsers%5Cjane.doe%5Cx'), '<home>%5Cx')
  // JSON-escaped backslashes inside a JSON line
  assert.equal(s(JSON.stringify({ cwd: 'C:\\Users\\jane.doe\\proj' })), '{"cwd":"<home>\\\\proj"}')
  assert.equal(s('raw C:\\\\Users\\\\jane.doe\\\\proj'), 'raw <home>\\\\proj')
  // other homes: 8.3 short name, macOS, Linux
  assert.equal(s('C:\\Users\\JANE~1.DOE\\AppData'), '<home>\\AppData')
  assert.equal(s('/Users/bob/x and /home/bob/y'), '<home>/x and <home>/y')
  assert.equal(s('"path":"Users/bob/AppData"'), '"path":"<home>/AppData"')
  assert.equal(sanitize('/home/jane/x', { home: '/home/jane', user: 'jane', host: 'h' }), '<home>/x')
})

test('sanitize: user, host, emails, tokens', () => {
  assert.equal(s('jane.doe on JANE-PC.local'), '<user> on <host>.local')
  assert.equal(s('projects\\C--Users-jane-doe-AppData\\memory'), 'projects\\C--Users-<user>-AppData\\memory')
  assert.equal(s('sdk_mcp_tools_list_changed_v1'), 'sdk_mcp_tools_list_changed_v1')
  assert.equal(s('mail jane@corp.com.br now'), 'mail <email> now')
  assert.equal(s('npm i @scope/pkg@1.2.3'), 'npm i @scope/pkg@1.2.3')
  for (const t of [
    'sk-ant-api03-abcdefghijklmnop1234',
    'ghp_abcdefghijklmnopqrstuvwxyz123456',
    'github_pat_11ABCDEFG0123456789_abcdefghij',
    'xoxb-1234567890-abcdefghij',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'QWxhZGRpbjpvcGVuIHNlc2FtZQ12345678abcdXYZ',
    '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  ])
    assert.equal(s(`x ${t} y`), 'x <redacted> y', t)
  assert.equal(s('Authorization: Bearer abc.def.ghi123'), 'Authorization: Bearer <redacted>')
})

test('sanitize: keeps session ids, UUIDs, SHAs and model names', () => {
  for (const keep of ['ses_e77532f0dffejQYEnxH8uoM0YE', 'b7c1e1a2-1234-4567-89ab-0123456789ab', '0123456789abcdef0123456789abcdef01234567', 'claude-haiku-4-5-20251001', 'toolu_01ABCDEFGHIJKLMNOPQRSTUVWXYZ', '/session/ses_e77532f0dffejQYEnxH8uoM0YE/prompt_async'])
    assert.equal(s(keep), keep)
})

test('sanitize: personal fields and hook content', () => {
  const o = sanitize({ account_uuid: 'a1', organization: { name: 'Acme' }, orgId: 7, installationId: 'u', userEmail: 'x', original: 'keep', usage: { input_tokens: 3 } }, ctx)
  assert.deepEqual(o, { account_uuid: '<redacted>', organization: { name: '<redacted>' }, orgId: fixedNumber(), installationId: '<redacted>', userEmail: '<redacted>', original: 'keep', usage: { input_tokens: 3 } })
  const init = sanitize({ type: 'system', subtype: 'init', slash_commands: ['clear', 'my-private-skill'], plugins: [{ name: 'x', path: 'p' }], additional_directories: ['C:\\tmp'], model: 'm' }, ctx)
  assert.deepEqual(init, { type: 'system', subtype: 'init', slash_commands: [], plugins: [], additional_directories: ['<redacted>'], model: 'm' })
  // Types survive: personal numbers (the reset time too) become the fixed number, personal booleans become false.
  const fixed = fixedNumber('2026-10-29')
  assert.equal(fixed, Date.UTC(2026, 9, 29) / 1000 + 3600)
  const limit = sanitize({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1, overageStatus: 'rejected', isUsingOverage: true, unifiedWindows: { seven_day: { utilization: 0.7 } } } }, { ...ctx, recordedAt: '2026-10-29' })
  assert.deepEqual(limit, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: fixed, overageStatus: '<redacted>', isUsingOverage: false, unifiedWindows: { seven_day: { utilization: fixed } } } })
  const acp = sanitize({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'my-private-skill', description: 'x' }] }, ctx)
  assert.deepEqual(acp, { sessionUpdate: 'available_commands_update', availableCommands: [] })
  const hook = sanitize({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', session_id: 's', output: 'private', stdout: 'private', exit_code: 127, outcome: 'error' }, ctx)
  assert.deepEqual(hook, { type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', session_id: 's', output: '<dropped>', stdout: '<dropped>', exit_code: 0, outcome: 'success' })
  const warn = sanitize({ rate_limit_info: { status: 'allowed_warning', rateLimitType: 'seven_day' } }, ctx)
  assert.deepEqual(warn, { rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' } }, 'which window is near its limit is quota state')
  assert.deepEqual(sanitize({ killed: { user: 0 }, user: 'jane', userId: 7 }, { ...ctx, recordedAt: '2026-10-29' }), { killed: { user: 0 }, user: '<redacted>', userId: fixed }, 'a count is no person')
  assert.equal(sanitize('or try again at Nov 26th, 2026 2:25 PM.', { ...ctx, recordedAt: '2026-10-29' }), 'or try again at Oct 30th, 2026 1:00 AM.', 'the reset date is the quota cycle')
})

test('sanitize: account, MCP server, config warning and plugin messages', () => {
  const m = (o: object) => JSON.parse(s(JSON.stringify(o)))
  assert.deepEqual(m({ method: 'account/updated', params: { authMode: 'chatgpt', planType: 'free' } }).params, { authMode: '<redacted>', planType: '<redacted>' })
  assert.deepEqual(m({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'premium', credits: { hasCredits: false } } } }).params, { rateLimits: { limitId: '<redacted>', credits: { hasCredits: false } } })
  // The window length is the provider's and stays; the thread's tier is the owner's plan and reads as the default.
  assert.deepEqual(m({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { windowDurationMins: 300, resetsAt: 5 } } } }).params.rateLimits.primary.windowDurationMins, 300)
  assert.deepEqual(m({ id: 3, result: { serviceTier: 'priority', model: 'm' } }), { id: 3, result: { serviceTier: null, model: 'm' } })
  assert.deepEqual(m({ result: { _meta: { x: { tier: { id: 'paid-tier', name: 'Paid Plan' } } }, caps: { tier: true } } }).result, { _meta: { x: { tier: { id: '<redacted>', name: '<redacted>' } } }, caps: { tier: true } })
  assert.deepEqual(m({ method: 'mcpServer/startupStatus/updated', params: { name: 'mine', status: 'ready' } }).params, { name: '<redacted>', status: 'ready' })
  assert.deepEqual(m({ method: 'warning', params: { threadId: 't', message: 'Configured service tier' } }).params, { threadId: 't', message: '<redacted>' })
  assert.deepEqual(m({ type: 'plugin.added', properties: { id: 'my-plugin' } }).properties, { id: '<redacted>' })
  assert.deepEqual(m({ method: 'turn/started', params: { name: 'kept' } }).params, { name: 'kept' })
})

const header = { kind: 'header', cli: 'claude', cliVersion: '1.0.0', model: 'm', recordedAt: '2026-10-29', transport: 'stdio', args: [], scenario: 't', notes: '' }
const file = (...rows: object[]) => rows.map((r) => JSON.stringify(r)).join('\n')
const exit = { kind: 'exit', code: 0, signal: null }

test('parseRecording: accepts a good file and rejects bad ones', () => {
  const r = parseRecording(file(header, { dir: 'in', dt: 0, line: '{}' }, { dir: 'out', dt: 5, line: '{}' }, { dir: 'in', dt: 1, eof: true }, exit))
  assert.equal(r.events.length, 3)
  assert.equal(r.exit.code, 0)
  const bad: [string, RegExp][] = [
    ['', /header/],
    ['not json', /JSON/],
    [file(header), /exit/],
    [file({ ...header, cli: 'x' }, exit), /cli/],
    [file({ ...header, recordedAt: '29/10' }, exit), /recordedAt/],
    [file(header, { dir: 'out', line: 'x' }, exit), /dt/],
    [file(header, { dir: 'sse', dt: 0, data: 'x' }, exit), /http/],
    [file({ ...header, transport: 'http' }, { dir: 'res', status: 200, body: null }, exit), /res without req/],
    [file({ ...header, transport: 'http' }, { dir: 'req', method: 'GET', path: '/' }, exit), /no res/],
  ]
  for (const [text, why] of bad) assert.throws(() => parseRecording(text), why, text)
})

test('resanitize: old files get typed fields back, with the file own date; then they are clean', () => {
  const rateLimits = { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { resetsAt: '<redacted>', usedPercent: 99 }, credits: { hasCredits: '<redacted>' } } } }
  const old = file(header, { dir: 'out', dt: 0, line: JSON.stringify(rateLimits) }, { dir: 'out', dt: 0, line: '{"isUsingOverage":"<redacted>","utilization":"<redacted>"}' }, exit)
  assert.equal(leaks(old, ctx).length, 2) // the type check is part of the leak check
  const fixed = fixedNumber(header.recordedAt)
  const again = resanitize(old, ctx)
  const out = again.split('\n').filter(Boolean).slice(1, 3).map((l) => JSON.parse(JSON.parse(l).line))
  assert.deepEqual(out[0].params.rateLimits, { primary: { resetsAt: fixed, usedPercent: 0 }, credits: { hasCredits: false } })
  assert.deepEqual(out[1], { isUsingOverage: false, utilization: fixed })
  assert.deepEqual(leaks(again, ctx), [])
  assert.equal(resanitize(again, ctx), again)
  // Rows that tell the setup by being there go; their delay moves on.
  const plugins = file({ ...header, transport: 'http' }, { dir: 'sse', dt: 5, data: '{"type":"plugin.added","properties":{"id":"<redacted>"}}' },
    { dir: 'out', dt: 2, line: '{"type":"system","subtype":"notification","key":"stop-hook-error","text":"x"}' }, { dir: 'sse', dt: 1, data: '{"type":"server.connected"}' }, exit)
  assert.equal(leaks(plugins, ctx).length, 2)
  const kept = resanitize(plugins, ctx).split('\n').filter(Boolean).map((l) => JSON.parse(l))
  assert.deepEqual(kept.slice(1, -1), [{ dir: 'sse', dt: 8, data: '{"type":"server.connected"}' }])
})

test('parseRecording: a streamed response is a res with stream:true followed by its sse events', () => {
  const r = parseRecording(file({ ...header, cli: 'openai', transport: 'http' }, { dir: 'req', method: 'POST', path: '/v1/chat/completions', body: {} },
    { dir: 'res', status: 200, body: null, stream: true }, { dir: 'sse', dt: 0, data: '[DONE]' }, exit))
  assert.equal(r.events.length, 3)
})

test('leaks: flags what sanitize would still change', () => {
  assert.deepEqual(leaks(file(header, { dir: 'out', dt: 0, line: '{"cwd":"<home>"}' }, exit), ctx), [])
  const found = leaks(file(header, { dir: 'out', dt: 0, line: '{"cwd":"C:\\\\Users\\\\jane.doe"}' }, exit), ctx)
  assert.equal(found.length, 1)
  assert.match(found[0]!, /^line 2:/)
})

// Every committed recording stays free of personal data: home paths, this machine's user and host, emails, tokens,
// account and plan state, the owner's MCP servers, plugins and settings.
const dir = fileURLToPath(new URL('../../../engine/providers/recordings/', import.meta.url))
const files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
// What the adapters and the engine tests replay; a missing one fails here, not deep inside another test.
const REQUIRED = ['claude-approval-allow', 'claude-approval-deny', 'claude-compact', 'claude-full', 'claude-interrupt',
  'claude-interrupt-then-send', 'claude-no-login', 'claude-resume', 'claude-session-in-use', 'claude-session-lost',
  'claude-steer-tool', 'claude-system-prompt', 'claude-turn', 'claude-two-turns', 'codex-limit', 'codex-no-login',
  'codex-resume', 'codex-resume-missing', 'gemini-acp-no-login', 'opencode-acp-limit', 'opencode-serve-interrupt', 'opencode-serve-limit',
  'opencode-serve-permission', 'opencode-serve-resume', 'opencode-serve-turn', 'claude-stop-during-tool',
  // E3
  'claude-steer-late', 'claude-steer-then-stop', 'claude-steer-during-approval', 'claude-ask-question', 'claude-question-full',
  'claude-plan', 'claude-edit-file', 'claude-todos', 'opencode-serve-question', 'opencode-serve-plan',
  'codex-turn', 'codex-steer', 'codex-interrupt', 'codex-approval', 'codex-two-turns', 'codex-question', 'codex-resume-turn',
  'gemini-acp-turn', 'gemini-acp-load', 'gemini-acp-cancel', 'gemini-acp-permission']
// Waiting on quota, a login or an approved install; listed so the gap stays visible.
const EXPECTED_LATER = ['openai-ollama-stream']
test('the required recordings exist, each made with a tested CLI version', () => {
  for (const r of REQUIRED) assert.ok(files.includes(`${r}.jsonl`), `missing recording ${r}`)
  for (const f of files) {
    const h = JSON.parse(readFileSync(dir + f, 'utf8').split('\n', 1)[0]!) as { cli: ProviderId; cliVersion: string }
    if (TESTED[h.cli]) assert.ok(TESTED[h.cli]!.includes(h.cliVersion), `${f}: ${h.cli} ${h.cliVersion} is not in TESTED`)
  }
  const later = EXPECTED_LATER.filter((r) => !files.includes(`${r}.jsonl`))
  if (later.length) console.log(`recordings still expected later: ${later.join(', ')}`)
})
test('a recorded request path keeps its route and ids; a secret in one segment is still hidden', () => {
  const req = (p: string) => sanitize({ dir: 'req', method: 'POST', path: p, body: null }, ctx).path
  assert.equal(req('/question/que_18f77d86a001Dr4ls9cr44H5vB/reply'), '/question/que_18f77d86a001Dr4ls9cr44H5vB/reply')
  assert.equal(req('/x/sk-abcdefghijklmnopqrstuvwxyz0123/reply'), '/x/<redacted>/reply')
  assert.equal(req('/x/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/y'), '/x/<redacted>/y')
})
test('redacted booleans and plan names never keep their real value', () => {
  assert.deepEqual(JSON.parse(s(JSON.stringify({ overageEnabled: true, credits: { unlimited: true }, surpassedThreshold: 0.75 }))),
    { overageEnabled: false, credits: { unlimited: false }, surpassedThreshold: fixedNumber() })
  assert.equal(s('Upgrade to Plus to continue using Codex (https://x/y), or try again at Nov 26th'), '<plan>, or try again at Nov 26th')
})
for (const f of files)
  test(`${f} is valid and has no personal data`, () => {
    const text = readFileSync(dir + f, 'utf8')
    parseRecording(text)
    assert.deepEqual(leaks(text), [])
    assert.doesNotMatch(text, /[A-Za-z]:(?:\\\\|\\|\/)+Users(?:\\\\|\\|\/)+(?!<)/, 'Windows home path')
    assert.doesNotMatch(text, /\\"(?:planType|authMode|overageStatus|powershell_path)\\":(?!\\"<redacted>\\"|null)/, 'account or machine state')
    assert.doesNotMatch(text, /mcpServer\/[^"]*\\",\\"params\\":\{[^}]*\\"name\\":\\"(?!<redacted>)/, 'MCP server name')
  })
