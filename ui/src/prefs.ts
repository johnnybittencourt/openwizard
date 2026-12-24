// Theme, language, motion and the chat choices of this browser: stored per browser, resolved live against the OS. No reload ever.
import { useSyncExternalStore } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { BrowserActionRequest, BrowserActionResult } from '../../shared/browserControl.js'
import { DEFAULT_ENTER_MODE, type EnterMode } from '../../shared/chat/keys.js'
import type { SnapShotCapture, SnapShotConfigPatch, SnapShotState } from '../../shared/snapshots.js'
import { isLang, resolveLang, type Lang } from '../../shared/i18n/index.js'
import { parseThemes, type Theme } from '../../shared/themeFile.js'
import { applyTheme, freshThemeId } from './themes.js'

export type ThemeSource = 'system' | 'light' | 'dark'
export type MotionPref = 'system' | 'reduce'
export type AwakeMode = 'work' | 'always' | 'off'
export type AwakeState = { mode: AwakeMode; active: boolean }
export type ReadSpeed = 1 | 1.25 | 1.5 | 2
export const READ_SPEEDS: readonly ReadSpeed[] = [1, 1.25, 1.5, 2]
export const parseReadSpeed = (v: string | null | undefined): ReadSpeed =>
  v === '1' ? 1 : v === '1.5' ? 1.5 : v === '2' ? 2 : 1.25
export const formatReadSpeed = (speed: ReadSpeed, lang: Lang): string =>
  `${lang === 'pt-BR' ? String(speed).replace('.', ',') : String(speed)}x`
/** origin: empty in a remote page's list for the servers it is not. */
export type Env = { id: string; name: string; origin: string; addedAt: number; shared?: { joinedId: string; owner: string } /* a share joined from this app */ }
export type EnvList = { current: string; items: Env[] }
export type EnvResult = { ok: boolean; error?: string; env?: Env }
/** A server's answer to one look: up with this app's session, up but the session is gone (revoked), or no answer. */
export type EnvStatus = 'online' | 'unpaired' | 'offline'
export type Prefs = { theme: ThemeSource; lang: Lang; motion: MotionPref; resolvedTheme: 'light' | 'dark'; resolvedMotion: 'reduce' | 'full'
  enterMode: EnterMode /* Enter while the agent works (Ctrl/Cmd+Enter does the other) */; planFirst: boolean /* new conversations start in plan mode */; notify: boolean /* system notice when an agent finishes or asks */
  bots: boolean /* optional bots mode */
  readSpeed: ReadSpeed /* read-aloud speech rate */
  favModels: readonly string[] /* starred models, 'provider:modelId' */
  themeDark: string; themeLight: string /* color theme per mode (themes.ts) */; accent: string | null /* null: the theme's */
  customThemes: readonly Theme[] /* new, duplicated or read from a file */ }

/** What the shell's updater reports: notes are the release body as text; manual = this system cannot update itself (download instead). */
export type DesktopUpdate =
  | { state: 'available' | 'downloaded'; version: string; notes?: string; releasedAt?: string; manual?: boolean }
  | { state: 'downloading'; version: string; notes?: string; percent: number }
  /** The release did not prove it comes from the owner (desktop/update-signature.cjs), so it was not installed. */
  | { state: 'refused'; version: string; reason: 'no_key' | 'unsigned' | 'bad_signature' | 'old_version' | 'bad_file' }
  | { state: 'checking' | 'idle' | 'error' }

export type WhatsNewInfo = { version: string; notes: string; releasedAt?: string }

declare global {
  interface Window {
    desktop?: { setTheme(source: ThemeSource): void; platform: string; token?(): Promise<string | null>
      browserScheme?(id: number, scheme: string): void
      browserFavicon?(id: number, url: string): Promise<string>
      browserWarm?(): void
      browserCapture?(id: number): Promise<string | null>
      browserCdp?(id: number, req: BrowserActionRequest): Promise<BrowserActionResult>
      browserInterrupt?(id: number): void
      browserClear?(partition: string, what: 'cookies' | 'cache' | 'all'): Promise<boolean>
      browserPip?(id: number, on: boolean): Promise<boolean>
      onPip?(cb: (id: number, on: boolean) => void): () => void
      /** A panel page asked for a tab: a link for a new window ('open', or 'open-bg' when middle-clicked), or Ctrl+T / Ctrl+W pressed in it. */
      onBrowserTab?(cb: (id: number, what: 'new' | 'close' | 'open' | 'open-bg', url: string) => void): () => void
      browserRecordArm?(id: number): Promise<boolean>
      browserRecordSave?(bytes: Uint8Array, mime: string): Promise<string | null>
      showFile?(file: string): void
      toFront?(): void
      pickFolder?(): Promise<string | null>
      onUpdate?(cb: (u: DesktopUpdate) => void): () => void; installUpdate?(): void; checkUpdate?(): Promise<{ checked: boolean }>
      whatsNew?(): Promise<WhatsNewInfo | null>; dismissWhatsNew?(): void
      awake?: { get(): Promise<AwakeState>; set(mode: AwakeMode): void; on(cb: (state: AwakeState) => void): () => void }
      snapshot?: {
        state(): Promise<SnapShotState | null>
        configure(patch: SnapShotConfigPatch): Promise<SnapShotState | null>
        capture(): Promise<{ ok: boolean; capture?: SnapShotCapture; error?: string }>
        onCaptured(cb: (capture: SnapShotCapture) => void): () => void
        onState(cb: (state: SnapShotState) => void): () => void
      }
      envs?: {
        list(): Promise<EnvList | null>
        /** The ones marked optional are for this computer's own page: a remote server's page does not get them. */
        add?(link: string, name?: string): Promise<EnvResult>
        switch(id: string): Promise<EnvResult>
        remove?(id: string): Promise<EnvResult>
        rename?(id: string, name: string): Promise<EnvResult>
        /** "Adicionar servidor": redeems the pairing link in the shell and saves the server; the window stays. */
        pair?(link: string, name?: string): Promise<EnvResult>
        status?(id: string): Promise<EnvStatus | null>
        /** A share joined from this app: the host opens as an environment with the guest session the local engine keeps. */
        openShared?(j: { id: string; base: string; session: string; title: string; owner: string }): Promise<EnvResult>
      }
      /** Invite links (openwizard://join?…) clicked anywhere: the waiting one, then each new one. Returns an unsubscribe. */
      onJoinLink?(cb: (link: string) => void): () => void }
  }
}

const key = (k: string) => `${BRAND.id}.${k}`
function read(k: string): string | null {
  try {
    return localStorage.getItem(key(k))
  } catch {
    return null
  }
}
function write(k: string, v: string): void {
  try {
    localStorage.setItem(key(k), v)
  } catch {} // private mode or blocked storage: the choice still applies to this window
}

const darkQuery = matchMedia('(prefers-color-scheme: dark)')
const reduceQuery = matchMedia('(prefers-reduced-motion: reduce)')
const listeners = new Set<() => void>()

function parseFavs(raw: string | null): string[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

const storedTheme = read('theme')
const storedLang = read('lang')
let choice = {
  theme: (storedTheme === 'light' || storedTheme === 'dark' ? storedTheme : 'system') as ThemeSource,
  lang: isLang(storedLang) ? storedLang : resolveLang(navigator.languages ?? [navigator.language]),
  motion: (read('motion') === 'reduce' ? 'reduce' : 'system') as MotionPref,
  enterMode: (read('enterMode') === 'steer' ? 'steer' : read('enterMode') === 'queue' ? 'queue' : DEFAULT_ENTER_MODE) as EnterMode,
  planFirst: read('planFirst') === '1',
  notify: read('notify') !== '0',
  bots: read('bots') !== '0', // on unless turned off in Configurações > Conversas
  readSpeed: parseReadSpeed(read('readSpeed')),
  favModels: parseFavs(read('favModels')),
  themeDark: read('themeDark') ?? 'openwizard',
  themeLight: read('themeLight') ?? 'openwizard',
  accent: read('accent') || null,
  customThemes: parseStoredThemes(read('customThemes')),
}

function parseStoredThemes(raw: string | null): Theme[] {
  try {
    return raw ? parseThemes(JSON.parse(raw), freshThemeId) : []
  } catch {
    return []
  }
}
let snapshot = resolve()

function resolve(): Prefs {
  const resolvedTheme = choice.theme === 'system' ? (darkQuery.matches ? 'dark' : 'light') : choice.theme
  const resolvedMotion = choice.motion === 'reduce' || reduceQuery.matches ? 'reduce' : 'full'
  return { ...choice, resolvedTheme, resolvedMotion }
}

function apply(): void {
  snapshot = resolve()
  const html = document.documentElement
  html.lang = snapshot.lang
  html.dataset.theme = snapshot.resolvedTheme
  html.dataset.themeSource = snapshot.theme
  html.dataset.motion = snapshot.resolvedMotion
  applyTheme(snapshot.resolvedTheme, snapshot.resolvedTheme === 'dark' ? choice.themeDark : choice.themeLight, choice.accent, choice.customThemes)
  for (const fn of listeners) fn()
}

/** Call once before first paint (first statement of main.tsx). */
export function initPrefs(): void {
  apply()
  window.desktop?.setTheme(choice.theme)
  darkQuery.addEventListener('change', apply)
  reduceQuery.addEventListener('change', apply)
}

/** What the previous app used, brought by its import: only where nothing was chosen here yet. */
export function adoptImported(s: { theme?: ThemeSource; lang?: Lang; favModels?: string[] } | undefined): void {
  if (s?.favModels?.length && read('favModels') === null) s.favModels.forEach(toggleFavModel)
  if (s?.theme && read('theme') === null) setTheme(s.theme)
  if (s?.lang && read('lang') === null) setLang(s.lang)
}

export function setTheme(theme: ThemeSource): void {
  choice = { ...choice, theme }
  write('theme', theme)
  window.desktop?.setTheme(theme)
  apply()
}

export function setLang(lang: Lang): void {
  choice = { ...choice, lang }
  write('lang', lang)
  apply()
}

export function setMotion(motion: MotionPref): void {
  choice = { ...choice, motion }
  write('motion', motion)
  apply()
}

export function setEnterMode(enterMode: EnterMode): void {
  choice = { ...choice, enterMode }
  write('enterMode', enterMode)
  apply()
}

export function toggleFavModel(key: string): void {
  const favModels = choice.favModels.includes(key) ? choice.favModels.filter((k) => k !== key) : [...choice.favModels, key]
  choice = { ...choice, favModels }
  write('favModels', JSON.stringify(favModels))
  apply()
}

export function setPlanFirst(planFirst: boolean): void {
  choice = { ...choice, planFirst }
  write('planFirst', planFirst ? '1' : '0')
  apply()
}

export function setColorTheme(mode: 'dark' | 'light', id: string): void {
  choice = mode === 'dark' ? { ...choice, themeDark: id } : { ...choice, themeLight: id }
  write(mode === 'dark' ? 'themeDark' : 'themeLight', id)
  apply()
}
/** Adds or replaces (same id) a theme of one's own and uses it for each mode it has. */
export function saveCustomTheme(theme: Theme): void {
  const customThemes = [...choice.customThemes.filter((t) => t.id !== theme.id), theme]
  choice = { ...choice, customThemes, ...(theme.dark ? { themeDark: theme.id } : {}), ...(theme.light ? { themeLight: theme.id } : {}) }
  write('customThemes', JSON.stringify(customThemes))
  if (theme.dark) write('themeDark', theme.id)
  if (theme.light) write('themeLight', theme.id)
  apply()
}
/** Removes a theme of one's own; a mode that used it goes back to the default theme. */
export function removeCustomTheme(id: string): void {
  const customThemes = choice.customThemes.filter((t) => t.id !== id)
  choice = { ...choice, customThemes, ...(choice.themeDark === id ? { themeDark: 'openwizard' } : {}), ...(choice.themeLight === id ? { themeLight: 'openwizard' } : {}) }
  write('customThemes', JSON.stringify(customThemes))
  write('themeDark', choice.themeDark)
  write('themeLight', choice.themeLight)
  apply()
}
export function setAccent(accent: string | null): void {
  choice = { ...choice, accent }
  write('accent', accent ?? '')
  apply()
}

export function setNotify(notify: boolean): void {
  choice = { ...choice, notify }
  write('notify', notify ? '1' : '0')
  apply()
  if (notify && typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission()
}

export function setBots(on: boolean): void {
  choice = { ...choice, bots: on }
  write('bots', on ? '1' : '0')
  apply()
}

export const getLang = (): Lang => snapshot.lang
export const getReadSpeed = (): ReadSpeed => choice.readSpeed

export function setReadSpeed(readSpeed: ReadSpeed): void {
  choice = { ...choice, readSpeed }
  write('readSpeed', String(readSpeed))
  apply()
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, () => snapshot)
}
