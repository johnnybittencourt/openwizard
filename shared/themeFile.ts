// A colour theme as stored in this browser and as a theme file (Configurações → Aparência → Temas):
// a name and the tokens of theme.css it overrides for dark and/or light mode. Anything else in a file is dropped.
export const TOKEN_KEYS = ['--bg-frame', '--bg-app', '--bg-sheet', '--surface', '--surface-raised', '--field', '--hover', '--active',
  '--text', '--text-2', '--text-3', '--accent', '--link', '--bubble-person', '--border', '--border-strong'] as const
export type TokenKey = (typeof TOKEN_KEYS)[number]
export type Tokens = Partial<Record<TokenKey, string>>
export type Theme = { id: string; name: string; dark?: Tokens; light?: Tokens; custom?: true }

export const MAX_CUSTOM_THEMES = 50
const COLOR = /^#[0-9a-f]{6}$/i

function tokensOf(raw: unknown): Tokens | undefined {
  if (typeof raw !== 'object' || !raw) return undefined
  const o = raw as Record<string, unknown>
  const pairs = TOKEN_KEYS.flatMap((k) => {
    const v = o[k]
    return typeof v === 'string' && COLOR.test(v) ? [[k, v.toLowerCase()] as const] : []
  })
  return pairs.length ? (Object.fromEntries(pairs) as Tokens) : undefined
}

/** One theme object or a list of { name, dark?, light? }; colours #rrggbb only. A theme keeps its id when it is a custom- one
 *  (stored themes), else gets `fresh(i)`. A theme without a name or without any colour is dropped. */
export function parseThemes(raw: unknown, fresh: (i: number) => string): Theme[] {
  const list: unknown[] = Array.isArray(raw) ? raw : [raw]
  return list.flatMap((x, i): Theme[] => {
    if (typeof x !== 'object' || !x) return []
    const o = x as Record<string, unknown>
    const name = typeof o.name === 'string' ? o.name.trim().slice(0, 40) : ''
    const dark = tokensOf(o.dark)
    const light = tokensOf(o.light)
    if (!name || (!dark && !light)) return []
    const id = typeof o.id === 'string' && /^custom-[\w-]{1,40}$/.test(o.id) ? o.id : fresh(i)
    return [{ id, name, custom: true, ...(dark ? { dark } : {}), ...(light ? { light } : {}) }]
  }).slice(0, MAX_CUSTOM_THEMES)
}

/** The file a theme downloads as: what parseThemes reads back. */
export const themeFile = (t: Theme): string => `${JSON.stringify({ name: t.name, ...(t.dark ? { dark: t.dark } : {}), ...(t.light ? { light: t.light } : {}) }, null, 2)}\n`
