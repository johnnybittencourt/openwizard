// Settings pages: device settings are stored in this browser, environment settings in the engine (settings.update prefs).
// Same hook for both; shared/settingsDefs.ts says which is which. Theme, language, motion and chat choices keep their own
// functions in prefs.ts.
import { useSyncExternalStore } from 'react'
import { BRAND } from '../../shared/brand.js'
import { DEF_BY_KEY, pick, validSetting, type SettingValue, type Values } from '../../shared/settings.js'
import { clockStyle } from '../../shared/chat/rows.js'
import { command, getJson, postJson } from './engine.js'
import { restoreToken } from './themes.js'
import type { ImportSettingsResult, ImportStatus } from '../../shared/import.js'
import { adoptImported, setNotify } from './prefs.js'
import { useStore } from './store.js'

const NS = `${BRAND.id}.settings`
function read(name: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(`${NS}.${name}`) ?? 'null')
  } catch {
    return null
  }
}
function write(name: string, v: unknown): void {
  try {
    localStorage.setItem(`${NS}.${name}`, JSON.stringify(v))
  } catch {} // blocked storage: the choice still applies to this window
}

const listeners = new Set<() => void>()
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn))

const stored = read('values')
let client: Values = Object.fromEntries(Object.entries(typeof stored === 'object' && stored ? stored : {}).filter(([k, v]) => DEF_BY_KEY.get(k)?.scope === 'client' && validSetting(k, v))) as Values
let version = 0

/** Cheap and synchronous for non-React code (the shortcut handlers, the composer). */
export const hasClientSetting = (key: string): boolean => key in client
export const getClientSetting = (key: string): SettingValue => pick(client, key)

const root = document.documentElement.style
let baseUi = '', baseMono = ''
function applyLook(): void {
  if (!baseUi) {
    const cs = getComputedStyle(document.documentElement)
    baseUi = cs.getPropertyValue('--font-ui')
    baseMono = cs.getPropertyValue('--font-mono')
  }
  const width = getClientSetting('chatWidth')
  if (width === 'comfortable') root.removeProperty('--chat-max')
  else root.setProperty('--chat-max', width === 'wide' ? '960px' : '100%')
  // Only a value the person set changes the look: the page defaults describe the product they came from, not this app's own.
  const set = (k: string) => hasClientSetting(k)
  applyContrast()
  if (set('glassOpacity')) {
    const g = Number(getClientSetting('glassOpacity'))
    root.setProperty('--glass-opacity', `${g}%`)
    root.setProperty('--glass-blur', g === 100 ? '0px' : '12px')
  } else {
    root.removeProperty('--glass-opacity')
    root.removeProperty('--glass-blur')
  }
  const blueOrange = getClientSetting('diffColorScheme') === 'blue-orange'
  document.documentElement.dataset.diffScheme = blueOrange ? 'blue-orange' : 'red-green'
  if (blueOrange) {
    root.setProperty('--diff-add', 'rgb(66 133 244 / 0.14)')
    root.setProperty('--diff-del', 'rgb(245 140 20 / 0.14)')
  } else {
    root.removeProperty('--diff-add')
    root.removeProperty('--diff-del')
  }
  root.setProperty('--panel-anim', `${Number(getClientSetting('panelAnimationDurationMs'))}ms`)
  const separate = getClientSetting('separateFonts') === true
  const composerFont = String(getClientSetting('fontFamilyComposer')).trim(), terminalFont = String(getClientSetting('fontFamilyTerminal')).trim()
  if (separate && composerFont) root.setProperty('--font-composer', `${composerFont}, var(--font-ui)`)
  else root.removeProperty('--font-composer')
  if (separate && terminalFont) root.setProperty('--font-terminal', `${terminalFont}, var(--font-mono)`)
  else root.removeProperty('--font-terminal')
  if (set('fontSizePrompt')) root.setProperty('--font-size-prompt', `${Number(getClientSetting('fontSizePrompt'))}px`)
  else root.removeProperty('--font-size-prompt')
  if (set('fontSizeTerminal')) root.setProperty('--font-size-terminal', `${Number(getClientSetting('fontSizeTerminal'))}px`)
  else root.removeProperty('--font-size-terminal')
  if (set('fontSizeCode')) root.setProperty('--font-size-code', `${Number(getClientSetting('fontSizeCode'))}px`)
  else root.removeProperty('--font-size-code')
  root.setProperty('-webkit-font-smoothing', getClientSetting('fontSmoothing') === false ? 'auto' : 'antialiased')
  const stamp = getClientSetting('timestampFormat')
  clockStyle.hour12 = stamp === '12-hour' ? true : stamp === '24-hour' ? false : undefined
  const size = Number(getClientSetting('fontSizeInterface'))
  for (const px of [12, 13, 14, 16, 18, 24, 32]) {
    if (size === 13) root.removeProperty(`--fs-${px}`)
    else root.setProperty(`--fs-${px}`, `${Math.round((px * size * 10) / 13) / 10}px`)
  }
  const sans = String(getClientSetting('fontFamilySans')).trim(), code = String(getClientSetting('fontFamilyCode')).trim()
  if (sans) root.setProperty('--font-ui', `${sans}, ${baseUi}`)
  else root.removeProperty('--font-ui')
  if (code) root.setProperty('--font-mono', `${code}, ${baseMono}`)
  else root.removeProperty('--font-mono')
}
// "Contraste": under 100 softens text and borders toward the background, over 100 pushes them toward the theme's strongest colour.
const CONTRAST_TOKENS = ['--text-2', '--text-3', '--text-4', '--border', '--border-strong']
function applyContrast(): void {
  CONTRAST_TOKENS.forEach(restoreToken) // start from the theme's own value
  const c = Number(getClientSetting('appearanceContrast'))
  if (c === 100) return
  const cs = getComputedStyle(document.documentElement)
  const target = document.documentElement.dataset.theme === 'light' ? 'black' : 'white'
  const base = Math.min(c, 100), boost = Math.max(c - 100, 0)
  for (const t of CONTRAST_TOKENS) {
    const v = cs.getPropertyValue(t).trim()
    if (v) root.setProperty(t, `color-mix(in srgb, color-mix(in srgb, ${v} ${base}%, transparent), ${target} ${t.startsWith('--border') ? boost / 4 : boost}%)`)
  }
}
let themeWatch: MutationObserver | undefined
const wantsNotice = (mode: SettingValue) => mode === 'notifications' || mode === 'notifications-and-sound'

/** Call once before first paint, after initPrefs. */
export function initSettings(): void {
  applyLook()
  themeWatch ??= new MutationObserver(applyContrast) // the theme changing re-reads the colours it softens
  themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  // The notice switch of earlier versions: its value carries over until the new choice is made.
  if (!('notificationMode' in client) && localStorage.getItem(`${BRAND.id}.notify`) === '0') client = { ...client, notificationMode: 'off' }
}

function syncDesktopSnapShot(): void {
  void window.desktop?.snapshot?.configure({
    enabled: getClientSetting('snapShotEnabled') === true,
    shortcut: String(getClientSetting('snapShotShortcut')),
    includeAccessibility: getClientSetting('snapShotIncludeAccessibility') === true,
  }).catch(() => {})
}

function setClient(key: string, v: SettingValue | undefined): void {
  const { [key]: _, ...rest } = client
  client = v === undefined ? rest : { ...rest, [key]: v }
  write('values', client)
  version++
  if (key === 'notificationMode') setNotify(wantsNotice(getClientSetting(key)))
  if (key === 'snapShotEnabled' || key === 'snapShotShortcut' || key === 'snapShotIncludeAccessibility') syncDesktopSnapShot()
  applyLook()
  listeners.forEach((f) => f())
}

/** Sets a setting (undefined = back to the default). Environment settings go to the engine; false when it refused. */
/** Who already joined a project of this person sees the new name too. */
async function tellShares(name: string): Promise<void> {
  const r = await getJson<{ shares?: { id: string }[] }>('/api/shares').catch(() => null)
  await Promise.all((r?.body?.shares ?? []).map((x) => postJson(`/api/shares/${encodeURIComponent(x.id)}/owner`, { name })))
}
export async function setSetting(key: string, v: SettingValue | undefined): Promise<boolean> {
  const d = DEF_BY_KEY.get(key)
  if (!d || (v !== undefined && !validSetting(key, v))) return false
  if (d.scope === 'client') {
    setClient(key, v)
    if (key === 'displayName') await tellShares(String(v ?? ''))
    return true
  }
  const r = await command('settings.update', { prefs: { [key]: v ?? d.def } })
  return !!r?.ok
}

/** The previous app's contrast and glass were tuned for its own colours: here they light up every border. */
const OLD_LOOK = ['appearanceContrast', 'glassOpacity']
/** What the previous app had on the screen: once per device, and only where nothing was chosen here. */
export function adoptAll(s: ImportSettingsResult | undefined): void {
  adoptImported(s)
  if (!s?.client || read('adopted')) return
  for (const [k, v] of Object.entries(s.client)) if (!OLD_LOOK.includes(k) && !hasClientSetting(k) && DEF_BY_KEY.get(k)?.scope === 'client' && validSetting(k, v)) setClient(k, v)
  write('adopted', 2)
}
/** The import may have run before the app knew these choices, so the desktop app looks for them when it opens. */
export async function adoptOnOpen(): Promise<void> {
  // 1.1.0-alpha.134 brought the old look too: take it back out, once.
  if (read('adopted') === true) {
    for (const k of OLD_LOOK) if (hasClientSetting(k)) setClient(k, undefined)
    write('adopted', 2)
  }
  if (!window.desktop || read('adopted')) return
  const r = await getJson<ImportStatus>('/api/import/status')
  if (r.body?.report) adoptAll({ ...(r.body.report.settings.client && { client: r.body.report.settings.client }), ...(r.body.report.settings.favModels && { favModels: r.body.report.settings.favModels }) })
}

/** Value of a setting, live: device settings from this browser, environment ones from the engine's state. */
export function useSetting(key: string): SettingValue {
  useSyncExternalStore(subscribe, () => version)
  const prefs = useStore((app) => app.state?.settings.prefs)
  return DEF_BY_KEY.get(key)?.scope === 'env' ? pick(prefs, key) : pick(client, key)
}

/** Whether a setting differs from its default (the reset button shows). */
export function useChanged(key: string): boolean {
  return useSetting(key) !== DEF_BY_KEY.get(key)?.def
}

/** Whether any device setting differs from its default (enables "Restore device defaults"). */
export function useHasChangedDeviceSettings(): boolean {
  useSyncExternalStore(subscribe, () => version)
  return Object.entries(client).some(([k, v]) => DEF_BY_KEY.get(k)?.def !== v)
}

/** Small JSON values kept per device that are not single settings (shortcuts, per-project icons and actions). */
const extras = new Map<string, unknown>()
export function useExtra<T>(name: string, parse: (raw: unknown) => T): T {
  useSyncExternalStore(subscribe, () => version)
  if (!extras.has(name)) extras.set(name, parse(read(name)))
  return extras.get(name) as T
}
/** The current value, for code that runs outside a render (two writers in a row must not overwrite each other). */
export function getExtra<T>(name: string, parse: (raw: unknown) => T): T {
  if (!extras.has(name)) extras.set(name, parse(read(name)))
  return extras.get(name) as T
}
export function setExtra(name: string, v: unknown, parse: (raw: unknown) => unknown): void {
  write(name, v)
  extras.set(name, parse(v))
  version++
  listeners.forEach((f) => f())
}

/** Every device setting back to its default ("Restore device defaults"). */
export function restoreDeviceDefaults(): void {
  client = {}
  write('values', client)
  version++
  setNotify(true)
  syncDesktopSnapShot()
  applyLook()
  listeners.forEach((f) => f())
}

/** The short sound of "Som" notifications; silent when audio is blocked. */
export function beep(): void {
  try {
    const ctx = new AudioContext()
    const osc = ctx.createOscillator(), gain = ctx.createGain()
    osc.frequency.value = 880
    gain.gain.setValueAtTime(0.08, ctx.currentTime)
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25)
    osc.connect(gain).connect(ctx.destination)
    osc.start()
    osc.stop(ctx.currentTime + 0.25)
    osc.onended = () => void ctx.close()
  } catch {}
}
