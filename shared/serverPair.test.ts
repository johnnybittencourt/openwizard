import assert from 'node:assert/strict'
import test from 'node:test'
import { isShortCode, normalizePairingCode, SHORT_CODE_ALPHABET, serverPairLink, shortCodeFrom } from './serverPair.js'

test('short codes: 32 readable symbols, shown as ABCD-EFGH, typed any way', () => {
  assert.equal(new Set(SHORT_CODE_ALPHABET).size, 32)
  assert.doesNotMatch(SHORT_CODE_ALPHABET, /[0O1I]/)
  const code = shortCodeFrom(Uint8Array.from([0, 1, 2, 3, 31, 32, 255, 64]))
  assert.equal(code, 'ABCD-9A9A')
  assert.ok(isShortCode(code) && isShortCode('abcd 9a9a') && isShortCode('ABCD9A9A'))
  for (const typed of ['ABCD-9A9A', 'abcd-9a9a', ' abcd 9a9a ', 'ABCD9A9A']) assert.equal(normalizePairingCode(typed), 'ABCD9A9A')
  // The long codes of the app's own links stay exactly as they are.
  assert.equal(normalizePairingCode(' Xy_-12abCDef34ghIJkl56mnOPqr78st '), 'Xy_-12abCDef34ghIJkl56mnOPqr78st')
  assert.ok(!isShortCode('ABC-DEFG') && !isShortCode('ABCDE-FGHI'))
})

test('Adicionar servidor: a link as is, a code with the address, clear refusals', () => {
  assert.deepEqual(serverPairLink(' https://ow.exemplo.com/pair#abc_DEF-123 '), { ok: true, link: 'https://ow.exemplo.com/pair#abc_DEF-123' })
  assert.deepEqual(serverPairLink('http://127.0.0.1:4420/pair/#X'), { ok: true, link: 'http://127.0.0.1:4420/pair#X' })
  assert.deepEqual(serverPairLink('abcd-efgh', 'minha-vps.ts.net'), { ok: true, link: 'https://minha-vps.ts.net/pair#ABCDEFGH' })
  assert.deepEqual(serverPairLink('ABCD EFGH', 'https://ow.exemplo.com:8443/qualquer'), { ok: true, link: 'https://ow.exemplo.com:8443/pair#ABCDEFGH' })
  assert.deepEqual(serverPairLink('ABCD-EFGH', 'localhost:4420'), { ok: true, link: 'http://localhost:4420/pair#ABCDEFGH' })
  assert.deepEqual(serverPairLink('ABCD-EFGH'), { ok: false, error: 'need_address' })
  assert.deepEqual(serverPairLink('ABCD-EFGH', 'https://user:pw@x.test'), { ok: false, error: 'invalid_link' })
  for (const bad of ['', 'qualquer coisa', 'https://ow.exemplo.com/', 'https://ow.exemplo.com/pair', 'ftp://x.test/pair#a', 'https://ow.exemplo.com/peer#a'])
    assert.deepEqual(serverPairLink(bad), { ok: false, error: 'invalid_link' }, bad)
})
