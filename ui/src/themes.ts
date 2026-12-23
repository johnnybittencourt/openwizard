// Color themes: each one overrides a few tokens of theme.css for dark and/or light mode (the rest stay). Applied as inline
// custom properties on <html>, so switching is one style write: no stylesheet swap, no repaint storm. The accent can be
// any color on top of any theme. A theme per mode, picked from a list beside a drawing of the app.
// Themes of one's own (new, duplicated or read from a file) live in this browser beside the built-in ones, same shape.
import type { Key } from '../../shared/i18n/index.js'
import type { Theme, Tokens } from '../../shared/themeFile.js'
export type { Theme } from '../../shared/themeFile.js'
export type Mode = 'dark' | 'light'

export const THEMES: Theme[] = [
  { id: 'openwizard', name: 'OpenWizard', dark: {}, light: {} },
  { id: 'meia-noite', name: 'Meia-noite', dark: { '--bg-frame': '#0a0d14', '--bg-app': '#121722', '--bg-sheet': '#0e121b', '--surface': '#182030',
    '--surface-raised': '#1b2436', '--field': '#182030', '--hover': '#1b2436', '--active': '#222c42', '--bubble-person': '#1d263a', '--accent': '#5b8cff',
    '--link': '#7aa2ff', '--text-3': '#8d97ab' } },
  { id: 'grafite', name: 'Grafite', dark: { '--bg-frame': '#121110', '--bg-app': '#1c1b19', '--bg-sheet': '#171614', '--surface': '#24221f',
    '--surface-raised': '#282623', '--field': '#24221f', '--hover': '#282623', '--active': '#302d29', '--bubble-person': '#2a2825', '--accent': '#e0a458',
    '--link': '#f0b86e', '--text-3': '#a39e96' } },
  { id: 'floresta', name: 'Floresta', dark: { '--bg-frame': '#0b100d', '--bg-app': '#131a16', '--bg-sheet': '#0f1512', '--surface': '#1a231e',
    '--surface-raised': '#1d2721', '--field': '#1a231e', '--hover': '#1d2721', '--active': '#243029', '--bubble-person': '#1f2a23', '--accent': '#3ecf8e',
    '--link': '#5fe0a4', '--text-3': '#8fa398' } },
  { id: 'ametista', name: 'Ametista', dark: { '--bg-frame': '#0f0c14', '--bg-app': '#18141f', '--bg-sheet': '#141019', '--surface': '#211b2a',
    '--surface-raised': '#251e2f', '--field': '#211b2a', '--hover': '#251e2f', '--active': '#2d2539', '--bubble-person': '#271f32', '--accent': '#a578ff',
    '--link': '#bb98ff', '--text-3': '#9d93ab' } },
  { id: 'papel', name: 'Papel', light: { '--bg-frame': '#ebe6dd', '--bg-app': '#f6f2ea', '--bg-sheet': '#fffdf8', '--surface': '#fffdf8',
    '--surface-raised': '#fffaf2', '--field': '#efe9de', '--hover': '#f0eadf', '--active': '#e8e1d4', '--bubble-person': '#ede6d9', '--accent': '#c2662d',
    '--link': '#a4521f', '--text': '#2a2621', '--text-2': '#4a443c', '--text-3': '#766e63' } },
  { id: 'nevoa', name: 'Névoa', light: { '--bg-frame': '#e3e8ef', '--bg-app': '#eff3f8', '--bg-sheet': '#ffffff', '--surface': '#ffffff',
    '--field': '#e6ebf2', '--hover': '#e9eef5', '--active': '#dfe5ee', '--bubble-person': '#e4eaf2', '--accent': '#2f6fe4', '--link': '#2257bd', '--text-3': '#5f6b7c' } },
]
export const ACCENTS = ['#007cf7', '#5b8cff', '#a578ff', '#f07ab5', '#fd5c63', '#ff9412', '#e0a458', '#3ecf8e', '#20b698']

/** What a theme is called on screen: the built-in ones in the person's language, their own as they named it. */
export const themeName = (t: (k: Key) => string, th: Theme): string =>
  th.id !== 'openwizard' && THEMES.includes(th) ? t(`sp.th.name.${th.id}` as Key) : th.name

const byId = (id: string, custom: readonly Theme[]) => [...THEMES, ...custom].find((t) => t.id === id) ?? THEMES[0]!
/** A theme fits a mode when it defines it (OpenWizard fits both). */
export const themesFor = (mode: Mode, custom: readonly Theme[] = []) => [...THEMES, ...custom].filter((t) => t[mode])

/** The inline properties for a mode: the theme's tokens, then the accent (a custom one wins over the theme's). */
export function tokensFor(mode: Mode, themeId: string, accent: string | null, custom: readonly Theme[] = []): Tokens {
  const t = byId(themeId, custom)
  const own = t[mode] ?? {}
  return { ...own, ...(accent ? { '--accent': accent, '--link': accent } : {}) }
}

/** A new custom theme id (stored themes keep theirs). */
export const freshThemeId = (i = 0): string => `custom-${Date.now().toString(36)}-${i}`

/** The five colours a theme editor sets; the other tokens follow them (tokensFromEdit). */
export const EDIT_KEYS = ['--bg-app', '--bg-frame', '--surface', '--text', '--accent'] as const
export type EditKey = (typeof EDIT_KEYS)[number]
export type EditColors = Required<Pick<Tokens, EditKey>>
/** The colours a theme editor starts from: the theme's own tokens over the base ones. */
export const editableOf = (mode: Mode, t: Theme | undefined): EditColors => ({ ...EDIT_BASE[mode], ...pickEdit(t?.[mode]) })
const pickEdit = (t: Tokens | undefined): Tokens => Object.fromEntries(EDIT_KEYS.flatMap((k) => {
  const v = t?.[k]
  return v ? [[k, v] as const] : []
})) as Tokens
const EDIT_BASE: Record<Mode, EditColors> = {
  dark: { '--bg-app': '#1a1a1a', '--bg-frame': '#0d0d0d', '--surface': '#212121', '--text': '#ffffff', '--accent': '#007cf7' },
  light: { '--bg-app': '#f5f5f6', '--bg-frame': '#e8e8eb', '--surface': '#ffffff', '--text': '#141414', '--accent': '#007cf7' },
}
/** a at p (0-1) over b, both #rrggbb. */
const mix = (a: string, b: string, p: number): string => {
  const [x, y] = [parseInt(a.slice(1), 16), parseInt(b.slice(1), 16)]
  return `#${[16, 8, 0].map((s) => Math.round(((x >> s) & 255) * p + ((y >> s) & 255) * (1 - p)).toString(16).padStart(2, '0')).join('')}`
}
/** The five colours an editor sets, spread to the tokens that follow them: sheets and fields are the surface, hover and the
 *  person bubble a touch of text on it, the quieter texts the text faded into the background. */
export const tokensFromEdit = (e: EditColors): Tokens => ({
  ...e, '--bg-sheet': e['--surface'], '--surface-raised': e['--surface'], '--field': e['--surface'],
  '--hover': mix(e['--text'], e['--surface'], 0.06), '--active': mix(e['--text'], e['--surface'], 0.1), '--bubble-person': mix(e['--text'], e['--surface'], 0.06),
  '--text-2': mix(e['--text'], e['--bg-app'], 0.82), '--text-3': mix(e['--text'], e['--bg-app'], 0.62), '--link': e['--accent'],
})

let applied: Tokens = {}
/** Puts back a token as the theme has it (its own value, or theme.css's). */
export function restoreToken(k: string): void {
  const v = applied[k as keyof Tokens]
  if (v) document.documentElement.style.setProperty(k, v)
  else document.documentElement.style.removeProperty(k)
}

export function applyTheme(mode: Mode, themeId: string, accent: string | null, custom: readonly Theme[] = []): void {
  const s = document.documentElement.style
  for (const k of Object.keys(applied)) s.removeProperty(k)
  applied = tokensFor(mode, themeId, accent, custom)
  for (const [k, v] of Object.entries(applied)) s.setProperty(k, v!)
}
