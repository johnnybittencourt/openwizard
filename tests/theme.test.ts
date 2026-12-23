import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

// Parses the token blocks of ui/src/theme.css (run from the repo root, like npm test).
const css = readFileSync(join(process.cwd(), 'ui/src/theme.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

function block(selector: RegExp): Map<string, string> {
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!selector.test(m[1]!.trim())) continue
    return new Map([...m[2]!.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((d) => [d[1]!, d[2]!.trim()]))
  }
  throw new Error(`no block for ${selector}`)
}

const shared = block(/^:root$/)
const dark = block(/\[data-theme="dark"\]$/)
const light = block(/^\[data-theme="light"\]$/)
const reduce = block(/^\[data-motion="reduce"\]$/)

function luminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i, `expected #rrggbb, got ${hex}`)
  const n = parseInt(hex.slice(1), 16)
  const lin = (c: number) => ((c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255)
}
/** a at p (0-1) over b, like color-mix(in srgb, a p%, b). */
function mix(a: string, b: string, p: number): string {
  const [x, y] = [parseInt(a.slice(1), 16), parseInt(b.slice(1), 16)]
  return `#${[16, 8, 0].map((s) => Math.round(((x >> s) & 255) * p + ((y >> s) & 255) * (1 - p)).toString(16).padStart(2, "0")).join("")}`
}
/** rgb(r g b / a) composited over an opaque #rrggbb, as the browser paints a tint on its background. */
function over(rgba: string, bg: string): string {
  const m = /^rgb\((\d+) (\d+) (\d+) \/ ([\d.]+)\)$/.exec(rgba)
  assert.ok(m, `expected rgb(r g b / a), got ${rgba}`)
  const hex = `#${[m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, '0')).join('')}`
  return mix(hex, bg, Number(m[4]))
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)]
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
}

test('contrast math matches the WCAG reference points', () => {
  assert.equal(contrast('#000000', '#ffffff').toFixed(1), '21.0')
  assert.equal(contrast('#777777', '#ffffff').toFixed(2), '4.48')
})

test('both themes define the same token set', () => {
  assert.deepEqual([...dark.keys()].sort(), [...light.keys()].sort())
  for (const k of dark.keys()) assert.ok(!shared.has(k), `${k} is both shared and themed`)
  for (const k of ['--bg-frame', '--bg-app', '--bg-sheet', '--surface', '--surface-raised', '--hover', '--active', '--border', '--text', '--text-2', '--text-3', '--text-4', '--accent', '--success', '--warning', '--danger', '--primary-bg', '--primary-fg'])
    assert.ok(dark.has(k), `missing ${k}`)
  for (const k of ['--font-ui', '--font-mono', '--fs-12', '--fs-32', '--ctl-24', '--ctl-36', '--ease-out', '--chat-max', '--panel-w', '--panel-diff-w',
    '--diff-fold']) assert.ok(shared.has(k), `missing ${k}`)
  for (const k of ['--diff-add', '--diff-del']) assert.ok(dark.has(k), `missing ${k}`)
  assert.equal(shared.get('--chat-max'), '736px')
  assert.equal(shared.get('--panel-w'), '280px')
})

for (const [name, t] of [['dark', dark], ['light', light]] as const) {
  const c = (fg: string, bg: string) => contrast(t.get(fg)!, t.get(bg)!)

  test(`${name}: text is readable`, () => {
    for (const bg of ['--bg-app', '--surface']) {
      assert.ok(c('--text', bg) >= 4.5, `--text on ${bg}`)
      assert.ok(c('--text-2', bg) >= 4.5, `--text-2 on ${bg}`)
      assert.ok(c('--text-3', bg) >= 3, `--text-3 on ${bg}`)
    }
    assert.ok(c('--primary-fg', '--primary-bg') >= 4.5, 'primary button')
  })

  test(`${name}: 8 distinct agent colors, readable on the app background`, () => {
    const agents = Array.from({ length: 8 }, (_, i) => t.get(`--agent-${i + 1}`)!)
    assert.equal(new Set(agents).size, 8)
    const initial = name === 'dark' ? '#141414' : '#ffffff' // the avatar letter on its colour
    for (const [i, a] of agents.entries())
      for (const bg of [t.get('--bg-app')!, t.get('--surface')!, initial]) assert.ok(contrast(a, bg) >= 4.5, `--agent-${i + 1} ${a} on ${bg}`)
  })

  test(`${name}: status text and the person bubble`, () => {
    for (const k of ['--success-text', '--warning-text', '--danger-text'])
      for (const bg of ['--bg-app', '--surface']) assert.ok(c(k, bg) >= 4.5, `${k} on ${bg}: ${c(k, bg).toFixed(2)}`)
    assert.equal(t.get('--bubble-person'), name === 'dark' ? '#242424' : '#ececee')
    assert.ok(c('--text', '--bubble-person') >= 4.5, 'text on the person bubble')
  })

  test(`${name}: diff lines keep --text readable on both tints`, () => {
    for (const k of ['--diff-add', '--diff-del'])
      for (const bg of ['--bg-app', '--surface']) {
        const r = contrast(t.get('--text')!, over(t.get(k)!, t.get(bg)!))
        assert.ok(r >= 4.5, `--text on ${k} over ${bg}: ${r.toFixed(2)}`)
      }
  })

  test(`${name}: file badge text on its 14% tint`, () => {
    for (const k of ['--link', '--agent-6', '--agent-3', '--agent-8', '--agent-4', '--text-3']) {
      const fg = t.get(k)!
      const r = contrast(fg, mix(fg, t.get('--surface')!, 0.14))
      assert.ok(r >= 4.5, `${k} ${fg} on its tint: ${r.toFixed(2)}`)
    }
  })
}

test('reduced motion zeroes every duration', () => {
  const durs = [...shared.keys()].filter((k) => k.startsWith('--dur-'))
  assert.ok(durs.length >= 7)
  assert.deepEqual([...reduce.keys()].sort(), durs.sort())
  for (const v of reduce.values()) assert.equal(v, '0ms')
})

// Blue only for an on switch; off = a white knob in the dark and a black one in the light (--text in each theme).
test('the switch: blue track when on, --text knob when off', () => {
  const shell = readFileSync(join(process.cwd(), 'ui/src/shell.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rule = (sel: string) => [...shell.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === sel)?.[2] ?? ''
  assert.match(rule('.switch::after'), /background:\s*var\(--text\)/)
  assert.match(rule('.switch[aria-checked="true"]'), /background:\s*var\(--accent\)/)
  assert.match(rule('.switch[aria-checked="true"]::after'), /background:\s*#fff\b/)
  assert.equal(dark.get('--text'), '#ffffff')
  assert.equal(light.get('--text'), '#141414')
})

// The header title starts from 0 and only grows: a title that shrinks from its content width takes a sliver from its neighbours.
test('header: the title starts from 0 and only grows', () => {
  const shell = readFileSync(join(process.cwd(), 'ui/src/shell.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rule = (sel: string) => [...shell.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === sel)?.[2] ?? ''
  for (const sel of ['.title']) assert.match(rule(sel), /flex:\s*\d+(\s+\d+\s+0(px|%)?)?\s*;/, sel)
  assert.doesNotMatch(rule('.crumbs'), /\bflex(-basis|-shrink)?:/)
})

// The command on an approval card reads as a block in both themes (in the light, --bg-sheet is the card's own white).
test('approval card: the command box stands out from the card in both themes', () => {
  const cards = readFileSync(join(process.cwd(), 'ui/src/cards.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rule = (sel: string) => [...cards.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find((m) => m[1]!.trim() === sel)?.[2] ?? ''
  const bg = (r: string) => /background:\s*var\((--[\w-]+)\)/.exec(r)?.[1] ?? ''
  const box = rule('.ap-mono'), edged = /border:\s*1px solid var\(--border(-strong)?\)/.test(box)
  for (const [name, th] of [['dark', dark], ['light', light]] as const)
    assert.ok(edged || th.get(bg(box)) !== th.get(bg(rule('.ap'))), `${name}: the command box is the card's color, with no edge`)
})
