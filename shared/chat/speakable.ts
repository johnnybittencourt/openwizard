// Markdown → short chunks for text-to-speech: no markup, code/tables/images named, paths cut to the file name.
import { format, type Lang } from '../i18n/index.js'
import { parse, type Block, type Inl } from './markdown.js'

const MAX = 200
const ends = (s: string) => (!s || /[.!?…:;,]$/.test(s) ? s : s + '.')
const PATH = /[^\s()'"`]*[\\/][^\s()'"`]*[\\/][^\s()'"`]*/g

function say(c: Inl[], lang: Lang): string {
  return c.map((n): string => {
    switch (n.t) {
      case 'text': case 'code': return n.v
      case 'br': return ' '
      case 'img': return ` ${format(lang, 'md.sayImage')} `
      case 'link': { const t = say(n.c, lang); return /^(https?:|mailto:|www\.)/i.test(t.trim()) ? format(lang, 'md.sayLink') : t }
      default: return say(n.c, lang)
    }
  }).join('')
}

function lines(b: Block[], lang: Lang, out: string[]): string[] {
  for (const x of b) {
    if (x.t === 'h') out.push(ends(say(x.c, lang).trim()))
    else if (x.t === 'p') out.push(ends(say(x.c, lang).trim()))
    else if (x.t === 'code') out.push(ends(format(lang, 'md.sayCode')))
    else if (x.t === 'table') out.push(ends(format(lang, 'md.sayTable')))
    else if (x.t === 'quote') lines(x.c, lang, out)
    else if (x.t === 'list') for (const it of x.items) { out.push(ends(say(it.c, lang).trim())); if (it.sub) lines([it.sub], lang, out) }
  }
  return out
}

/** Sentences packed into chunks of at most 200 chars; a longer sentence breaks at the last ; : , then the last space. */
export function speakable(md: string, lang: Lang): string[] {
  const chunks: string[] = []
  let cur = ''
  const add = (p: string) => {
    if (cur && cur.length + 1 + p.length <= MAX) cur += ' ' + p
    else { if (cur) chunks.push(cur); cur = p }
  }
  for (const block of lines(parse(md), lang, [])) {
    const text = block.replace(PATH, (p) => (/\p{L}/u.test(p) ? p.replace(/[\\/]+$/, '').split(/[\\/]/).pop()! : p))
    for (let s of text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?…])\s+/)) {
      while (s.length > MAX) {
        const w = s.slice(0, MAX)
        let k = Math.max(w.lastIndexOf(';'), w.lastIndexOf(':'), w.lastIndexOf(',')) + 1
        if (k <= 0) k = w.lastIndexOf(' ')
        if (k <= 0) k = MAX
        add(s.slice(0, k).trim())
        s = s.slice(k).trim()
      }
      if (s) add(s)
    }
  }
  if (cur) chunks.push(cur)
  return chunks
}
