import assert from 'node:assert/strict'
import test from 'node:test'
import { toUrl, webLink } from '../shared/url.js'

test('address bar: localhost gets http, a domain gets https, full URLs stay, words are not URLs', () => {
  assert.equal(toUrl('localhost:5173'), 'http://localhost:5173')
  assert.equal(toUrl(' 127.0.0.1:3000/app '), 'http://127.0.0.1:3000/app')
  assert.equal(toUrl('example.com/docs'), 'https://example.com/docs')
  assert.equal(toUrl('http://x.test'), 'http://x.test')
  assert.equal(toUrl('como fazer login'), null)
  assert.equal(toUrl(''), null)
})

test('address bar: words are searched with the chosen engine, a bad custom URL falls back to DuckDuckGo', async () => {
  const { addressTarget, searchTemplate, browserPartition, PARTITION_OK } = await import('../shared/browserPrefs.js')
  assert.equal(addressTarget('como logar', searchTemplate('google', '')), 'https://www.google.com/search?q=como%20logar')
  assert.equal(addressTarget('example.com', searchTemplate('google', '')), 'https://example.com')
  assert.equal(addressTarget('a b', searchTemplate('custom', 'https://x.test/?q=%s')), 'https://x.test/?q=a%20b')
  assert.equal(searchTemplate('custom', 'https://%s.test/'), 'https://duckduckgo.com/?q=%s')
  assert.equal(searchTemplate('custom', 'no placeholder'), 'https://duckduckgo.com/?q=%s')
  assert.equal(browserPartition('default'), 'persist:browser')
  assert.equal(browserPartition('Work Account!'), 'persist:browser-work-account')
  assert.ok(PARTITION_OK.test(browserPartition('x y')) && !PARTITION_OK.test('persist:other'))
})

test('browser: the private profile has an in-memory session, profiles are validated, history keeps the newest 50 without credentials', async () => {
  const b = await import('../shared/browserPrefs.js')
  assert.equal(b.browserPartition('incognito'), 'browser-incognito')
  assert.ok(b.PARTITION_OK.test('browser-incognito') && !b.PARTITION_OK.test('browser-other'))
  assert.deepEqual(b.parseProfiles([{ id: 'work', name: ' Trabalho ' }, { id: 'work', name: 'dup' }, { id: 'default', name: 'x' }, { id: 'Bad Id', name: 'x' }, { id: 'a', name: '' }, 3]), [{ id: 'work', name: 'Trabalho' }])
  assert.equal(b.parseProfiles(Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, name: 'n' }))).length, b.PROFILE_MAX)
  assert.equal(b.freeProfileName('Novo', ['Novo', 'Novo 2']), 'Novo 3')
  let h: ReturnType<typeof b.pushHistory> = []
  h = b.pushHistory(h, 'https://user:pw@x.test/a', 1, 'A')
  h = b.pushHistory(h, 'ftp://x.test', 2)
  h = b.pushHistory(h, 'https://y.test', 3)
  h = b.pushHistory(h, 'https://x.test/a', 4)
  assert.deepEqual(h.map((e) => [e.url, e.at, e.title]), [['https://x.test/a', 4, 'A'], ['https://y.test/', 3, undefined]])
  for (let i = 0; i < 60; i++) h = b.pushHistory(h, `https://z.test/${i}`, 10 + i)
  assert.equal(h.length, b.HISTORY_MAX)
  assert.deepEqual(b.parseHistory({ p: [{ url: 'javascript:1', at: 1 }, { url: 'https://a.test/', at: 2 }], q: 5 }), { p: [{ url: 'https://a.test/', at: 2 }] })
  assert.equal(b.stepZoom(1, 1), 1.1)
  assert.equal(b.stepZoom(1, -1), 0.9)
  assert.equal(b.stepZoom(2, 1), 2)
  assert.equal(b.stepZoom(0.5, -1), 0.5)
  assert.deepEqual(['ERR_CONNECTION_REFUSED', 'ERR_NAME_NOT_RESOLVED', 'ERR_CERT_DATE_INVALID', 'ERR_PAGE_CRASHED', 'ERR_X'].map(b.loadErrorKind), ['refused', 'dns', 'cert', 'crashed', 'other'])
  assert.ok(b.validViewport(375, 667) && !b.validViewport(100, 667) && !b.validViewport(3840, 3840) && !b.validViewport(375.5, 667))
})

test("a connector's link: only a whole web address, with no user or password in it", () => {
  assert.equal(webLink('https://auth.example.com/ok?state=1'), 'https://auth.example.com/ok?state=1')
  assert.equal(webLink('http://localhost:3000/'), 'http://localhost:3000/')
  for (const bad of ['javascript:alert(1)', 'file:///C:/x.exe', 'ms-settings:privacy', 'https://bank.com@evil.test/', 'example.com', '', null, `https://x.test/${'a'.repeat(4_000)}`])
    assert.equal(webLink(bad), null, String(bad).slice(0, 40))
})
