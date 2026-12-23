import assert from 'node:assert/strict'
import test from 'node:test'
import {
  addAllowedBrowserSite,
  BROWSER_ELEMENTS_MAX,
  BROWSER_TEXT_MAX_BYTES,
  BROWSER_WAIT_MAX_MS,
  browserUtf8Bytes,
  clampScrollAmount,
  clampWaitTimeout,
  detectSensitiveBrowserAction,
  formatBrowserReadOutput,
  findElementByText,
  formatBrowserTabs,
  formatInteractiveElements,
  isAllowedBrowserUrl,
  isBrowserSiteAllowed,
  isSystemBrowserCommand,
  listBrowserTabs,
  maskPasswordValue,
  normalizeBrowserSite,
  normalizeScrollDirection,
  parseAllowedBrowserSites,
  removeAllowedBrowserSite,
  requiresBrowserApproval,
  serializeAllowedBrowserSites,
  trimVisibleText,
} from './browserControl.js'

test('listBrowserTabs lists only browser tabs and marks the one the tools act on', () => {
  const tabs = [
    { id: 'notes', kind: 'notes' },
    { id: 'browser:1', kind: 'browser', url: 'http://a.test', page: 'A' },
    { id: 'browser:2', kind: 'browser', title: 'Minha aba' },
  ]
  assert.deepEqual(listBrowserTabs(tabs, 'browser:1'), [
    { id: 'browser:1', url: 'http://a.test', title: 'A', active: true },
    { id: 'browser:2', url: '', title: 'Minha aba', active: false },
  ])
  // Another kind active: the last browser tab is the one used (as the panel bridge does).
  assert.deepEqual(listBrowserTabs(tabs, 'notes').map((x) => x.active), [false, true])
  assert.deepEqual(listBrowserTabs([], null), [])
  assert.equal(formatBrowserTabs([]), 'No browser tabs open.')
  assert.equal(requiresBrowserApproval('tabs', 'ask'), false)
})

test('trimVisibleText normalizes newlines and caps UTF-8 bytes without splitting surrogate pairs', () => {
  const short = trimVisibleText('  hello  \r\n\r\n\r\n  world  ')
  assert.equal(short.text, 'hello\n\n  world')
  assert.equal(short.truncated, false)

  const big = 'a'.repeat(BROWSER_TEXT_MAX_BYTES + 2_000)
  const trimmed = trimVisibleText(big)
  assert.equal(trimmed.truncated, true)
  assert.ok(browserUtf8Bytes(trimmed.text) <= BROWSER_TEXT_MAX_BYTES)
  assert.equal(trimmed.text.length, BROWSER_TEXT_MAX_BYTES)

  // Multi-byte emoji (4 UTF-8 bytes, 2 UTF-16 code units): never split a surrogate pair.
  const emojis = '🚀'.repeat(10)
  const cut = trimVisibleText(emojis, 10) // fits 2 emojis (8 bytes), not 3 (12 bytes)
  assert.equal(cut.truncated, true)
  assert.equal(cut.text, '🚀🚀')
  assert.ok(browserUtf8Bytes(cut.text) <= 10)
})

test('formatInteractiveElements assigns short refs, masks passwords, strips unsafe hrefs, and caps length', () => {
  const els = formatInteractiveElements([
    { tag: 'BUTTON', text: '  Save changes  ' },
    { tag: 'input', type: 'password', label: 'Senha', value: 'super-secret-123' },
    { tag: 'input', type: 'password', label: 'Empty pass', value: '' },
    { tag: 'input', type: 'email', label: 'Email', value: 'user@example.com' },
    { tag: 'a', text: 'Docs', href: 'https://example.com/docs' },
    { tag: 'a', text: 'Bad', href: 'javascript:alert(1)' },
  ])
  assert.equal(els.length, 6)
  assert.equal(els[0]?.ref, 'e1')
  assert.equal(els[0]?.tag, 'button')
  assert.equal(els[0]?.text, 'Save changes')

  assert.equal(els[1]?.ref, 'e2')
  assert.equal(els[1]?.value, '••••')
  assert.equal(JSON.stringify(els).includes('super-secret-123'), false)

  assert.equal(els[2]?.value, undefined)
  assert.equal(els[3]?.value, 'user@example.com')
  assert.equal(els[4]?.href, 'https://example.com/docs')
  assert.equal(els[5]?.href, undefined)

  assert.equal(maskPasswordValue('PASSWORD', 'abc'), '••••')
  assert.equal(maskPasswordValue('password', ''), undefined)
  assert.equal(maskPasswordValue('text', 'hello'), 'hello')

  const many = Array.from({ length: BROWSER_ELEMENTS_MAX + 25 }, (_, i) => ({ tag: 'button', text: `Btn ${i}` }))
  assert.equal(formatInteractiveElements(many).length, BROWSER_ELEMENTS_MAX)
})

test('isAllowedBrowserUrl permits only http(s) URLs', () => {
  assert.equal(isAllowedBrowserUrl('http://localhost:5173/app'), true)
  assert.equal(isAllowedBrowserUrl('https://example.com/path?a=1'), true)
  assert.equal(isAllowedBrowserUrl('file:///etc/passwd'), false)
  assert.equal(isAllowedBrowserUrl('chrome://settings'), false)
  assert.equal(isAllowedBrowserUrl('javascript:alert(1)'), false)
  assert.equal(isAllowedBrowserUrl('data:text/html,hi'), false)
  assert.equal(isAllowedBrowserUrl('not a url'), false)
})

test('requiresBrowserApproval follows access level and always allows reading', () => {
  for (const level of ['ask', 'edits', 'full'] as const) {
    assert.equal(requiresBrowserApproval('read', level), false)
    assert.equal(requiresBrowserApproval('scroll', level), false)
    assert.equal(requiresBrowserApproval('wait', level), false)
  }
  for (const op of ['navigate', 'click', 'type'] as const) {
    assert.equal(requiresBrowserApproval(op, 'ask'), true)
    assert.equal(requiresBrowserApproval(op, 'edits'), true)
    assert.equal(requiresBrowserApproval(op, 'full'), false)
  }
})

test('timeout, scroll clamping, and output formatting', () => {
  assert.equal(clampWaitTimeout(undefined), 5_000)
  assert.equal(clampWaitTimeout(50), 100)
  assert.equal(clampWaitTimeout(60_000), BROWSER_WAIT_MAX_MS)
  assert.equal(clampScrollAmount(undefined), 500)
  assert.equal(clampScrollAmount(10), 50)
  assert.equal(clampScrollAmount(99_999), 5_000)
  assert.equal(normalizeScrollDirection('up'), 'up')
  assert.equal(normalizeScrollDirection('other'), 'down')

  const text = formatBrowserReadOutput({
    tabId: 'b1',
    url: 'http://localhost:5173',
    title: 'Demo',
    text: 'Hello page',
    elements: [{ ref: 'e1', tag: 'button', text: 'Submit' }],
    errors: ['TypeError: x is undefined'],
    screenshot: '/tmp/shot.png',
  })
  assert.ok(text.includes('Page: Demo — http://localhost:5173'))
  assert.ok(text.includes('Screenshot: /tmp/shot.png'))
  assert.ok(text.includes('[e1] button "Submit"'))
  assert.ok(text.includes('TypeError: x is undefined'))
  assert.ok(text.includes('Hello page'))
})

test('site-allow rules normalize, parse, serialize, add, and remove origins', () => {
  assert.equal(normalizeBrowserSite('https://Example.COM/path?q=1'), 'https://example.com')
  assert.equal(normalizeBrowserSite('http://localhost:5173/app'), 'http://localhost:5173')
  assert.equal(normalizeBrowserSite('example.org'), 'https://example.org')
  assert.equal(normalizeBrowserSite('file:///etc/passwd'), null)
  assert.equal(normalizeBrowserSite('javascript:alert(1)'), null)

  const list = addAllowedBrowserSite([], 'http://localhost:5173/page')
  assert.deepEqual(list, ['http://localhost:5173'])
  assert.equal(isBrowserSiteAllowed('http://localhost:5173/other', list), true)
  assert.equal(isBrowserSiteAllowed('http://localhost:3000/', list), false)

  const serialized = serializeAllowedBrowserSites(addAllowedBrowserSite(list, 'https://app.example.com/x'))
  assert.deepEqual(parseAllowedBrowserSites(serialized), ['http://localhost:5173', 'https://app.example.com'])
  assert.deepEqual(removeAllowedBrowserSite(parseAllowedBrowserSites(serialized), 'http://localhost:5173'), ['https://app.example.com'])
})

test('detectSensitiveBrowserAction flags passwords, payments, deletions, and sending', () => {
  assert.equal(
    detectSensitiveBrowserAction({ op: 'type', element: { tag: 'input', type: 'password', label: 'Senha' }, text: '123' }),
    'password',
  )
  assert.equal(
    detectSensitiveBrowserAction({ op: 'fill', fields: [{ ref: 'e1', value: 'x', element: { tag: 'input', type: 'password' } }] }),
    'password',
  )
  assert.equal(
    detectSensitiveBrowserAction({ op: 'click', element: { tag: 'button', text: 'Finalizar compra' } }),
    'payment',
  )
  assert.equal(
    detectSensitiveBrowserAction({ op: 'click', element: { tag: 'button', text: 'Delete account' } }),
    'delete',
  )
  assert.equal(
    detectSensitiveBrowserAction({ op: 'click', element: { tag: 'button', text: 'Enviar mensagem' } }),
    'send',
  )
  assert.equal(
    detectSensitiveBrowserAction({ op: 'click', element: { tag: 'button', text: 'Next step' } }),
    null,
  )
  assert.equal(
    detectSensitiveBrowserAction({ op: 'read', element: { tag: 'button', text: 'Delete account' } }),
    null,
  )
})

test('requiresBrowserApproval respects allowed sites, full mode, and always asks for sensitive actions', () => {
  const allowed = ['http://localhost:5173']
  assert.equal(requiresBrowserApproval('click', 'ask', { site: 'http://localhost:5173', allowedSites: allowed }), false)
  assert.equal(requiresBrowserApproval('click', 'ask', { site: 'https://other.test', allowedSites: allowed }), true)
  assert.equal(requiresBrowserApproval('click', 'full', { site: 'https://other.test', allowedSites: [] }), false)
  // Sensitive actions ALWAYS ask, even on allowed sites and in full mode.
  assert.equal(requiresBrowserApproval('click', 'ask', { site: 'http://localhost:5173', allowedSites: allowed, sensitive: 'delete' }), true)
  assert.equal(requiresBrowserApproval('click', 'full', { site: 'http://localhost:5173', allowedSites: allowed, sensitive: 'payment' }), true)
  assert.equal(requiresBrowserApproval('type', 'full', { site: 'http://localhost:5173', allowedSites: allowed, sensitive: 'password' }), true)
})

test('isSystemBrowserCommand blocks shelling out to external browsers', () => {
  assert.equal(isSystemBrowserCommand('start https://example.com'), true)
  assert.equal(isSystemBrowserCommand('open http://localhost:5173'), true)
  assert.equal(isSystemBrowserCommand('xdg-open https://example.com'), true)
  assert.equal(isSystemBrowserCommand('npm test'), false)
  assert.equal(isSystemBrowserCommand('node server.js'), false)
})

test('snapshot keeps rich-app state and flags a page that is still loading', () => {
  const [box, status, opt] = formatInteractiveElements([
    { tag: 'div', role: 'textbox', label: 'Comentário', value: 'oi', editable: true, focused: true },
    { tag: 'button', text: 'Status: A fazer', expanded: true },
    { tag: 'div', role: 'option', text: 'Revisão', selected: false },
  ])
  assert.deepEqual(box, { ref: 'e1', tag: 'div', role: 'textbox', label: 'Comentário', value: 'oi', editable: true, focused: true })
  assert.equal(status?.expanded, true)
  assert.equal(opt?.selected, false)
  const out = formatBrowserReadOutput({ url: 'http://x.test', title: 'T', text: '', elements: [box!, status!], errors: [], loading: true })
  assert.match(out, /still loading/)
  assert.match(out, /\[e1\] div\[role=textbox\] "Comentário" \(value="oi", editable, focused\)/)
  assert.match(out, /\[e2\] button "Status: A fazer" \(expanded\)/)
  assert.doesNotMatch(formatBrowserReadOutput({ url: 'u', title: 't', text: '', elements: [], errors: [] }), /loading/)
})

test('findElementByText resolves a visible name to a ref: exact before partial, accents and case ignored, roles filter', () => {
  const els = formatInteractiveElements([
    { tag: 'button', text: 'Salvar rascunho' },
    { tag: 'button', text: 'Salvar' },
    { tag: 'button', text: 'Status: A fazer' },
    { tag: 'div', role: 'option', text: 'Em revisão' },
    { tag: 'div', role: 'option', text: 'Revisão' },
    { tag: 'input', placeholder: 'Resumo' },
    { tag: 'button', text: 'Excluir', disabled: true },
  ])
  assert.equal(findElementByText(els, 'salvar')?.ref, 'e2')
  assert.equal(findElementByText(els, 'Status')?.ref, 'e3')
  assert.equal(findElementByText(els, 'revisao', { roles: ['option'] })?.ref, 'e5')
  assert.equal(findElementByText(els, 'Salvar', { roles: ['option'] }), null)
  assert.equal(findElementByText(els, 'resumo')?.ref, 'e6')
  assert.equal(findElementByText(els, 'nada disso'), null)
  assert.equal(findElementByText(els, '  '), null)
})
