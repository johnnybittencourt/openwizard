// Settings pages: lookups and validation shared by the UI (device settings) and the engine (environment settings).
import { PROVIDERS, type ProviderId } from './views.js'
import { DEFS, type SettingDef, type SettingValue } from './settingsDefs.js'
export { DEFS, type SettingDef, type SettingValue }

export type Values = Record<string, SettingValue>
export const DEF_BY_KEY: ReadonlyMap<string, SettingDef> = new Map(DEFS.map((d) => [d.key, d]))
/** What the Settings pages, their search and the palette show: only settings the app already follows (the rest stay stored). */
export const SHOWN_DEFS: readonly SettingDef[] = DEFS.filter((d) => d.wired)
export const MAX_TEXT = 4_000

/** Whether v is an allowed value for the setting: right type, an offered option, inside the range. */
export function validSetting(key: string, v: unknown): v is SettingValue {
  const d = DEF_BY_KEY.get(key)
  if (!d) return false
  if (d.kind === 'bool') return typeof v === 'boolean'
  if (d.kind === 'choice') return typeof v === 'string' && !!d.opts?.includes(v)
  if (d.kind === 'int') return typeof v === 'number' && Number.isInteger(v) && v >= (d.min ?? -Infinity) && v <= (d.max ?? Infinity)
  return typeof v === 'string' && v.length <= MAX_TEXT
}

/** A patch of environment settings: only known environment keys, each with a valid value. */
export function validEnvPrefs(x: unknown): x is Values {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false
  const e = Object.entries(x)
  return e.length <= DEFS.length && e.every(([k, v]) => DEF_BY_KEY.get(k)?.scope === 'env' && validSetting(k, v))
}

/** The stored value when valid, else the default (a stored value from a version with other limits never breaks a page; an unknown key is false). */
export function pick(values: Readonly<Record<string, unknown>> | undefined, key: string): SettingValue {
  const v = values?.[key]
  return validSetting(key, v) ? v : (DEF_BY_KEY.get(key)?.def ?? false)
}

/** A provider's custom CLI binary from providerBinaryPaths ('' = the one found on PATH). */
export function binaryPathOf(prefs: Readonly<Record<string, unknown>> | undefined, provider: string): string {
  try {
    const v: unknown = JSON.parse(String(pick(prefs, 'providerBinaryPaths')) || '{}')
    const one = v && typeof v === 'object' ? (v as Record<string, unknown>)[provider] : undefined
    return typeof one === 'string' ? one.trim() : ''
  } catch {
    return ''
  }
}
/** providerBinaryPaths with one provider's path set ('' removes it). */
export function withBinaryPath(prefs: Readonly<Record<string, unknown>> | undefined, provider: string, value: string): string {
  let all: Record<string, unknown> = {}
  try {
    const v: unknown = JSON.parse(String(pick(prefs, 'providerBinaryPaths')) || '{}')
    if (v && typeof v === 'object' && !Array.isArray(v)) all = { ...(v as Record<string, unknown>) }
  } catch {}
  if (value.trim()) all[provider] = value.trim()
  else delete all[provider]
  return Object.keys(all).length ? JSON.stringify(all) : ''
}

export const MAX_SNOOZE_PRESETS = 8
const SNOOZE_DAYS = ['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']
export type SnoozePreset = { kind: 'after'; minutes: number } | { kind: 'at'; day: string; time: string }

/** "60m, 2h, 1d, tomorrow 09:00": one preset per comma-separated part; null when any part is not understood. */
export function parseSnoozePresets(text: string): SnoozePreset[] | null {
  const parts = text.split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.length > MAX_SNOOZE_PRESETS) return null
  const out: SnoozePreset[] = []
  for (const p of parts) {
    const after = /^(\d{1,5})\s*([mhd])$/i.exec(p)
    const at = /^([a-z]+)\s+([01]\d|2[0-3]):([0-5]\d)$/i.exec(p)
    if (after) {
      const minutes = Number(after[1]) * { m: 1, h: 60, d: 1440 }[after[2]!.toLowerCase() as 'm' | 'h' | 'd']
      if (minutes < 1 || minutes > 30 * 1440) return null
      out.push({ kind: 'after', minutes })
    } else if (at && SNOOZE_DAYS.includes(at[1]!.toLowerCase())) out.push({ kind: 'at', day: at[1]!.toLowerCase(), time: `${at[2]}:${at[3]}` })
    else return null
  }
  return out
}

export type ModelSelection = { provider: ProviderId; model: string }

/** "provider:model" (or just "provider"); null when empty or the provider is not one the app knows. */
export function parseModelSelection(text: string): ModelSelection | null {
  const [head = '', ...rest] = text.trim().split(':')
  const provider = PROVIDERS.find((p) => p === head.trim().toLowerCase())
  return provider ? { provider, model: rest.join(':').trim() } : null
}

/** A setting the person changed on purpose (stored values hold only what was changed): behaviour that would
 *  otherwise differ from before the setting existed follows it only then. */
export const isSet = (values: Readonly<Record<string, unknown>> | undefined, key: string): boolean => values !== undefined && key in values
