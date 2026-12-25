// The driver of the panel's browser (desktop/browserCdp.cjs) on a page made by hand: what always asks stops before anything is
// pressed or typed, and a search or a harmless button goes through. The script that names what is pressed runs for real.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'

const { runBrowserCdp } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', 'desktop', 'browserCdp.cjs'))

type El = Record<string, any>
function el(tag: string, attrs: Record<string, string> = {}, text = '', more: El = {}): El {
  const e: El = {
    nodeType: 1, isConnected: true, tagName: tag.toUpperCase(), innerText: text, type: attrs.type ?? (tag === 'button' ? 'submit' : ''), value: attrs.value ?? '', href: attrs.href,
    getBoundingClientRect: () => ({}), getAttribute: (n: string) => attrs[n] ?? null, getRootNode: () => ({}), ownerDocument: { body: null }, querySelector: () => null,
    closest: (sel: string) => (sel === 'form' ? e.form ?? null : attrs.search ? e : null), ...more,
  }
  return e
}
/** The parts share a box, with no form around them. */
function loose(...parts: El[]): El[] {
  const box = { querySelectorAll: () => parts.filter((p) => p.tagName === 'BUTTON'), parentElement: null }
  for (const p of parts) p.parentElement = box
  return parts
}
function form(...parts: El[]): El[] {
  const f = { elements: parts, querySelectorAll: () => [] }
  for (const p of parts) p.form = f
  return parts
}

/** `focused` has the focus; `byRef` answers to numbers; `read` is what a new reading of the page lists. */
function page(focused: El | null, byRef: Record<string, El> = {}, read: El[] = []) {
  const did: string[] = []
  const world = vm.createContext({ document: { activeElement: focused, querySelectorAll: () => [], nodeType: 9 }, window: { __owRefEls: undefined as unknown } })
  vm.runInContext('window.__owRefEls = new Map()', world)
  for (const [ref, e] of Object.entries(byRef)) (world.window as { __owRefEls: Map<string, El> }).__owRefEls.set(ref, e)
  const answer = (src: string): unknown => {
    if (src.includes('const key = ')) return vm.runInContext(src, world)
    if (src.includes('NON_TEXT_INPUTS')) {
      const e = byRef[/wantRef = "(\w+)"/.exec(src)![1]!]!
      return { ok: true, x: 1, y: 1, textField: /^(INPUT|TEXTAREA)$/.test(e.tagName), editable: !!e.isContentEditable }
    }
    if (src.includes("const SEL = ")) return { elements: read }
    return src.includes('let root = document') ? { password: world.document.activeElement?.type === 'password' } : 0
  }
  const view = Object.assign(new EventEmitter(), {
    id: 1, isDestroyed: () => false, isCrashed: () => false, getURL: () => 'https://a.example/', getTitle: () => '', setBackgroundThrottling() {}, isLoadingMainFrame: () => false,
    insertText: async (s: string) => void did.push(`text ${s}`),
    sendInputEvent: (e: { type: string; keyCode: string }) => void (e.type === 'keyDown' && did.push(`key ${e.keyCode}`)),
    debugger: { isAttached: () => true, sendCommand: async (m: string, p: { expression: string; type: string }) => {
      if (m === 'Runtime.evaluate') return { result: { value: answer(p.expression) } }
      if (p.type === 'mousePressed') did.push('press')
      return {}
    } },
  })
  return async (req: object) => {
    did.length = 0
    const r = await runBrowserCdp(view, { id: 'x', conversationId: 'c', expectSite: 'https://a.example', ...req })
    return [r.ok ? 'ok' : r.error, ...did]
  }
}

test('a press that sends, deletes or pays stops first, whatever way it is asked', async () => {
  const send = el('button', {}, 'Send message')
  assert.deepEqual(await page(send)({ op: 'key', key: 'Enter' }), ['sensitive:send:Send message'])
  assert.deepEqual(await page(send)({ op: 'key', key: 'Space' }), ['sensitive:send:Send message'])
  assert.deepEqual(await page(send)({ op: 'key', key: 'Enter', sensitive: 'send' }), ['ok', 'key Enter'], 'the person said yes')
  assert.deepEqual(await page(send)({ op: 'key', key: 'Enter', sensitive: 'password' }), ['sensitive:send:Send message'], 'a yes to something else')

  const [to] = form(el('input'), el('button', { type: 'button' }, 'Cancel'), el('button', {}, 'Send')) as [El]
  assert.deepEqual(await page(to, { e1: to })({ op: 'type', ref: 'e1', text: 'hi', submit: true }), ['sensitive:send:Send'], 'before any text')
  assert.deepEqual(await page(to, { e1: to })({ op: 'fill', fields: [{ ref: 'e1', value: 'hi' }], submit: true }), ['sensitive:send:Send'])
  assert.deepEqual(await page(to, { e1: to })({ op: 'type', ref: 'e1', text: 'hi', submit: true, sensitive: 'send' }), ['ok', 'press', 'text hi', 'key Enter'])

  const chat = el('div', { 'aria-label': 'Message' }, 'draft', { isContentEditable: true })
  assert.deepEqual(await page(chat)({ op: 'key', key: 'Enter' }), ['sensitive:send:Message'], 'a chat box has no button to read')
  assert.deepEqual(await page(chat)({ op: 'key', key: 'Shift+Enter' }), ['ok', 'key Enter'])
  assert.deepEqual(await page(chat)({ op: 'key', key: 'Control+Shift+Enter' }), ['sensitive:send:Message'], 'only Shift alone is a new line')
  for (const key of ['Enter+', '+ Enter +', 'Space+']) assert.deepEqual(await page(send)({ op: 'key', key }), ['sensitive:send:Send message'], key)
  assert.deepEqual(await page(el('iframe'))({ op: 'key', key: 'Enter' }), ['sensitive:send:'], 'a frame of another site')

  const del = el('button', {}, 'Delete')
  assert.deepEqual(await page(null, { e9: del })({ op: 'click', ref: 'e9' }), ['sensitive:delete:Delete'], 'an old number')
  assert.deepEqual(await page(null, { e9: del }, [{ ref: 'e9', tag: 'button', text: 'Delete' }])({ op: 'click', target: 'Del' }), ['sensitive:delete:Delete'])
  assert.deepEqual(await page(null, { e9: del })({ op: 'type', ref: 'e9', text: '' }), ['sensitive:delete:Delete'], 'typing presses the element first')
  assert.deepEqual(await page(null, { e9: del })({ op: 'click', ref: 'e9', sensitive: 'delete' }), ['ok', 'press'])
})

test('writing in a payment field asks, whatever the agent calls it and by whichever way', async () => {
  const cards = [el('input', { autocomplete: 'cc-number' }), el('input', { autocomplete: 'section-a billing cc-csc' }), el('input', { name: 'cardNumber' }), el('input', { id: 'cc-exp' }), el('input', { name: 'numero_cartao' }), el('input', { name: 'cardNumber1' }),
    el('input', { placeholder: 'CVV' }), el('input', { 'aria-label': 'Card number' })]
  for (const c of cards) {
    const name = c.getAttribute('aria-label') ?? c.getAttribute('placeholder') ?? ''
    assert.deepEqual(await page(c, { e1: c })({ op: 'type', ref: 'e1', text: '4' }), [`sensitive:payment:${name}`])
    assert.deepEqual(await page(c, { e1: c })({ op: 'fill', fields: [{ ref: 'e1', value: '4' }] }), [`sensitive:payment:${name}`])
    for (const key of ['4', 'Control+V']) assert.deepEqual(await page(c)({ op: 'key', key }), [`sensitive:payment:${name}`], key)
    assert.deepEqual(await page(c, { e1: c })({ op: 'type', ref: 'e1', text: '4', sensitive: 'payment' }), ['ok', 'press', 'text 4'])
  }
  const [card, box] = [cards[0]!, el('input', { 'aria-label': 'Name' })]
  assert.deepEqual(await page(card, { e1: box })({ op: 'type', ref: 'e1', text: '4' }), ['sensitive:payment:', 'press'], 'the page moved the cursor to it')
  const pass = el('input', { type: 'password' })
  assert.deepEqual(await page(pass, { e1: pass })({ op: 'type', ref: 'e1', text: 'x' }), ['sensitive:password:'])
  // A card and a password in one form: a yes to each, and only both let it go.
  const both = { op: 'fill', fields: [{ ref: 'e1', value: '4' }, { ref: 'e2', value: 'x' }] }
  assert.equal((await page(card, { e1: card, e2: pass })({ ...both, sensitive: 'payment' }))[0], 'sensitive:password:')
  assert.equal((await page(card, { e1: card, e2: pass })({ ...both, sensitive: 'password', approved: ['payment'] }))[0], 'ok')
})

test('Enter asks when the page has a button that pays or deletes and none that Enter surely presses', async () => {
  for (const make of [form, loose]) for (const [text, reason] of [['Pay now', 'payment'], ['Delete project', 'delete'], ['Send', 'send']]) {
    const [box] = make(el('input', { 'aria-label': 'Name' }), el('button', { type: 'button' }, 'Cancel'), el('button', { type: 'button' }, text)) as [El]
    const asks = [`sensitive:${reason}:${text}`]
    assert.deepEqual(await page(box)({ op: 'key', key: 'Enter' }), asks)
    assert.deepEqual(await page(box, { e1: box })({ op: 'type', ref: 'e1', text: 'x', submit: true }), asks)
    assert.deepEqual(await page(box, { e1: box })({ op: 'fill', fields: [{ ref: 'e1', value: 'x' }], submit: true }), asks)
  }
})

test('Enter in a field with only an icon beside it, or inside a component, asks for the button that pays further out', async () => {
  const pay = el('button', { type: 'button' }, 'Pay now')
  const ask = ['sensitive:payment:Pay now']
  const around = (more: El[], parentElement: El | null = null): El => ({ querySelectorAll: () => more, parentElement, getRootNode: () => ({}) })
  for (const icon of [el('button', { type: 'button', 'aria-label': 'Clear' }), el('button', { type: 'button' }, '\u00d7')]) {
    const box = el('input', { 'aria-label': 'Name' }, '', { parentElement: around([icon], around([icon, pay])) })
    assert.deepEqual(await page(box)({ op: 'key', key: 'Enter' }), ask)
  }
  const inside = el('input', { 'aria-label': 'Name' }, '', { parentElement: null, getRootNode: () => ({ host: { ...around([pay]), parentElement: around([pay]) } }) })
  assert.deepEqual(await page(inside)({ op: 'key', key: 'Enter' }), ask)
  // An icon that sends still counts when the next box is a whole page of buttons, and the nearest named button ends the search.
  const sendIcon = el('button', { type: 'button', 'aria-label': 'Send' })
  const chat = el('input', { 'aria-label': 'Name' }, '', { parentElement: around([sendIcon], around([sendIcon, ...Array.from({ length: 9 }, () => pay)])) })
  assert.deepEqual(await page(chat)({ op: 'key', key: 'Enter' }), ['sensitive:send:Send'])
  const save = el('button', { type: 'button' }, 'Save')
  const address = el('input', { 'aria-label': 'Address' }, '', { parentElement: around([save], around([save, pay])) })
  assert.deepEqual(await page(address)({ op: 'key', key: 'Enter' }), ['ok', 'key Enter'])
})

test('Enter that would press something else once the text is there is not repeated: the text would be written twice', async () => {
  const [box] = form(el('input'), el('button', {}, 'Record')) as [El]
  const later = el('button', {}, 'Delete')
  assert.match((await page(later, { e1: box })({ op: 'type', ref: 'e1', text: 'hi', submit: true })).join(), /^typed_not_sent.*,press,text hi$/)
})

test('a search, a sign-in or a harmless button never asks', async () => {
  const [q] = form(el('input', { type: 'search', placeholder: 'Search post' }), el('button', {}, 'Search')) as [El]
  const [area] = form(el('textarea', { role: 'combobox', title: 'Search' })) as [El]
  const [pass] = form(el('input', { type: 'password' }), el('button', {}, 'Sign in')) as [El]
  const [title] = form(el('input', { 'aria-label': 'Post title' }), el('button', {}, 'Save'), el('button', {}, 'Delete')) as [El]
  for (const f of [q, area, pass, title, el('input', { type: 'text', placeholder: 'Filter' }), el('a', { href: 'https://a.example/post/1' }, 'Read more'), el('body')]) {
    if (f.tagName === 'BODY') f.ownerDocument.body = f
    assert.deepEqual(await page(f)({ op: 'key', key: 'Enter' }), ['ok', 'key Enter'], f.innerText || f.getAttribute('placeholder') || f.tagName)
  }
  assert.deepEqual(await page(q, { e1: q })({ op: 'type', ref: 'e1', text: 'send', submit: true }), ['ok', 'press', 'text send', 'key Enter'])
  assert.deepEqual(await page(null, { e2: el('button', {}, 'Next') })({ op: 'click', ref: 'e2' }), ['ok', 'press'])
  // Ordinary forms, with a button that would ask somewhere near.
  const del = () => el('button', { type: 'button' }, 'Delete')
  const near = [form(el('input', { type: 'search' }), del()), loose(el('input', { type: 'search' }), del()), loose(el('input', { placeholder: 'Pesquisar' }), del()),
    form(el('input', { autocomplete: 'billing street-address', name: 'address' }), el('button', {}, 'Save'), del()), loose(el('input', { autocomplete: 'postal-code' }), el('button', {}, 'Save')),
    loose(el('input', { 'aria-label': 'Title' }), ...Array.from({ length: 9 }, del))]
  for (const [f] of near as [El][]) assert.deepEqual(await page(f, { e1: f })({ op: 'type', ref: 'e1', text: 'x', submit: true }), ['ok', 'press', 'text x', 'key Enter'])
  for (const more of [{ name: 'discard' }, { name: 'postcard_number' }, { name: 'idCardHolder' }, { id: 'account' }, { autocomplete: 'one-time-code' }, { autocomplete: 'street-address' }] as Record<string, string>[]) {
    const f = el('input', more)
    assert.deepEqual(await page(f, { e1: f })({ op: 'fill', fields: [{ ref: 'e1', value: 'x' }] }), ['ok', 'press', 'text x'], JSON.stringify(more))
  }
  const shop = el('body', {}, 'Checkout: pay now')
  shop.ownerDocument.body = shop
  assert.deepEqual(await page(shop)({ op: 'key', key: 'j' }), ['ok', 'key j'], 'a shortcut of the page')
  assert.deepEqual(await page(el('textarea', {}, 'send'))({ op: 'key', key: 'Tab' }), ['ok', 'key Tab'])
})
