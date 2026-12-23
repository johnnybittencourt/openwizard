// Text catalog shared by UI and engine. No dependency: {name} placeholders and "one|other" plurals on vars.n.
import { en } from './en.js'
import { ptBR } from './pt-BR.js'

export type Lang = 'pt-BR' | 'en'
export type Key = keyof typeof ptBR
export type Vars = Record<string, string | number>

const catalogs: Record<Lang, Record<Key, string>> = { 'pt-BR': ptBR, en }

const rules = new Map<Lang, Intl.PluralRules>()

export function format(lang: Lang, key: Key, vars?: Vars): string {
  let s = catalogs[lang][key]
  if (s.includes('|')) {
    const [one = '', other = ''] = s.split('|')
    const n = Number(vars?.n ?? 0)
    let pr = rules.get(lang)
    if (!pr) rules.set(lang, (pr = new Intl.PluralRules(lang)))
    // ponytail: CLDR calls 0 "one" in pt; the UI reads "0 agentes", so 0 is plural in every language.
    s = n !== 0 && pr.select(n) === 'one' ? one : other
  }
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s
}

/** pt-BR first: English only when the first preferred language is English. */
export function resolveLang(languages: readonly string[]): Lang {
  return languages[0]?.toLowerCase().startsWith('en') ? 'en' : 'pt-BR'
}

export function isLang(v: unknown): v is Lang {
  return v === 'pt-BR' || v === 'en'
}
