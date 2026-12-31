// The one redaction module: secrets in data, log lines (e-mails and the home folder too), and paths another person reads.
import assert from 'node:assert/strict'
import os from 'node:os'
import test from 'node:test'
import { forLog, hidePaths, redact, redactEvent } from './redact.js'

test('redact: token formats and known exact values, deep, types kept', () => {
  const known = new Set(['meu-segredo-exato'])
  const out = redact({ a: 'Authorization: Bearer abcdefgh12345678', b: ['ghp_' + 'a'.repeat(36), 'glpat-' + 'b'.repeat(20)], n: 3,
    c: 'x meu-segredo-exato y', d: 'AIza' + 'c'.repeat(35), e: '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----' }, known)
  assert.deepEqual(out, { a: 'Authorization: Bearer <redacted>', b: ['<redacted>', '<redacted>'], n: 3, c: 'x <redacted> y', d: '<redacted>',
    e: '<redacted>' })
  for (const [from, to] of [
    ['ya29.' + 'a'.repeat(30), '<redacted>'], ['GOCSPX-' + 'b'.repeat(28), '<redacted>'], ['1//0' + 'c'.repeat(40), '<redacted>'],
    ['https://hooks.slack.com/services/T0/B0/xyz', 'https://hooks.slack.com/services/<redacted>'],
    ['https://acme.webhook.office.com/webhookb2/abc@def/IncomingWebhook/1', 'https://acme.webhook.office.com/<redacted>'],
    ['redis://:S3cr3tPass@cache.example.com:6379', 'redis://:<redacted>@cache.example.com:6379'],
    ['postgres://u:p@ss@h/db', 'postgres://u:<redacted>@h/db'],
    ['origin https://ana:s3nha@git.exemplo.com/a.git (fetch)', 'origin https://ana:<redacted>@git.exemplo.com/a.git (fetch)'],
  ] as const) assert.equal(redact(from), to)
  for (const same of ['http://localhost:5173/@vite/client', '["http://localhost:5173","ana@example.com"]', 'postgres://app:${DB_PASS}@db/app', 'https://github.com/a/b.git'])
    assert.equal(redact(same), same)
  // Long text made of short pieces is what a quadratic rule chokes on: seconds instead of milliseconds here.
  for (const piece of ['a-', 'foo.bar.', '-eyJaaaaaaaa', 'a://b:', 'a+a.']) {
    const at = process.cpuUsage().user
    redact(piece.repeat(200_000 / piece.length))
    const ms = (process.cpuUsage().user - at) / 1000
    assert.ok(ms < 1_000, `${piece}: ${ms} ms`)
  }
  assert.equal(redact('write to ana@example.com'), 'write to ana@example.com', 'live chat keeps addresses: that is the person\'s work')
})

test('forLog: stack lines without secrets, e-mails or the home folder', () => {
  const home = os.homedir()
  const e = new Error(`falhou para ana.silva@mail.example.com com sk-${'x'.repeat(20)} em ${home}${home.includes('\\') ? '\\' : '/'}proj`)
  const line = forLog(e)
  assert.ok(!line.includes('ana.silva') && !line.includes('mail.example.com'), line)
  assert.ok(!line.includes('sk-x'), line)
  assert.ok(!line.includes(home), line)
  assert.match(line, /<email>/)
  assert.match(line, /~[\\/]proj/)
  assert.equal(forLog('git@ não é segredo'), 'git@ não é segredo')
})

test('hidePaths: folders by label, longest first, any separator form, never a longer name or an empty root', () => {
  const folders = { '/home/ana/site': '.', '': 'nada', '/': 'raiz' }
  const v = { t: 'leia /home/ana/site/a.ts e /home/ana/.ssh/id e /home/anabel/x', list: ['/home/ana/site'], n: 1 }
  assert.deepEqual(hidePaths(v, folders, '/home/ana'), { t: 'leia ./a.ts e ~/.ssh/id e /home/anabel/x', list: ['.'], n: 1 })
  // A Windows folder, as written, with forward slashes, and JSON-escaped inside a tool's input text.
  const win = 'C:\\Users\\ana\\proj'
  const json = JSON.stringify({ file_path: 'C:\\Users\\ana\\proj\\a.ts' })
  assert.equal(hidePaths(`${win}\\a C:/Users/ana/proj/b ${json}`, { [win]: '.' }, ''), `.\\a ./b {"file_path":".\\\\a.ts"}`)
  assert.equal(hidePaths('nada aqui', {}, ''), 'nada aqui')
})

test("redactEvent: the address of a connector's link card stays whole, unless it carries a secret of ours", () => {
  const url = 'https://auth.example.com/authorize?access_token=abcdefgh12345678&token=ghp_' + 'a'.repeat(36)
  const card = (tool: string) => ({ t: 'request', detail: { tool, input: { url, message: 'ghp_' + 'a'.repeat(36) } } })
  assert.notEqual(redact(url), url)
  assert.deepEqual(redactEvent(card('connector_link'), new Set()).detail.input, { url, message: '<redacted>' })
  assert.notEqual(redactEvent(card('connector_ask'), new Set()).detail.input.url, url)
  assert.ok(!redactEvent(card('connector_link'), new Set(['abcdefgh12345678'])).detail.input.url.includes('abcdefgh12345678'))
})
