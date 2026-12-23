// Shared SnapShots types and shortcut/filename helpers used by both the desktop shell and the UI.

export const DEFAULT_SNAPSHOT_SHORTCUT = 'mod+shift+2'

export type SnapShotSound = 'off' | 'soft-pop' | 'camera-shutter'

export type SnapShotError = 'invalid_shortcut' | 'shortcut_taken' | 'permission_denied'

export type SnapShotState = {
  enabled: boolean
  shortcut: string
  accelerator: string | null
  registered: boolean
  error: SnapShotError | null
  platform: string
}

export type SnapShotConfigPatch = {
  enabled?: boolean
  shortcut?: string
  includeAccessibility?: boolean
}

export type SnapShotCapture = {
  id: string
  dataUrl: string
  name: string
  mimeType: string
  width: number
  height: number
  sourceName: string
  capturedAt: number
  accessibilityText?: string
}

const ACCEL_KEYS: Readonly<Record<string, string>> = {
  space: 'Space',
  enter: 'Return',
  escape: 'Escape',
  backspace: 'Backspace',
  delete: 'Delete',
  tab: 'Tab',
  arrowup: 'Up',
  arrowdown: 'Down',
  arrowleft: 'Left',
  arrowright: 'Right',
  '+': 'Plus',
}

const PUNCT_KEYS = new Set(['[', ']', '-', '=', ';', "'", ',', '.', '/', '\\', '`'])

/** Converts an internal chord (e.g. "mod+shift+2") to an Electron globalShortcut accelerator ("CommandOrControl+Shift+2").
 *  Returns null when the chord has no primary modifier (Ctrl/Alt/Cmd) or an unsupported key. */
export function chordToAccelerator(chord: string): string | null {
  const raw = chord.trim().toLowerCase()
  if (!raw) return null
  const parts = raw.split('+')
  if (parts.length >= 2 && parts.at(-1) === '' && parts.at(-2) === '') {
    parts.pop()
    parts[parts.length - 1] = '+'
  }
  const key = parts.pop() ?? ''
  if (!key || !parts.length) return null

  let hasMod = false
  let hasCtrl = false
  let hasAlt = false
  let hasShift = false
  for (const p of parts) {
    if (p === 'mod') hasMod = true
    else if (p === 'ctrl') hasCtrl = true
    else if (p === 'alt') hasAlt = true
    else if (p === 'shift') hasShift = true
    else return null
  }
  if (!hasMod && !hasCtrl && !hasAlt) return null

  let accelKey: string | null = null
  if (key in ACCEL_KEYS) accelKey = ACCEL_KEYS[key]!
  else if (/^[a-z]$/.test(key)) accelKey = key.toUpperCase()
  else if (/^[0-9]$/.test(key)) accelKey = key
  else if (/^f([1-9]|1[0-9]|2[0-4])$/.test(key)) accelKey = key.toUpperCase()
  else if (PUNCT_KEYS.has(key)) accelKey = key
  if (!accelKey) return null

  const mods: string[] = []
  if (hasMod) mods.push('CommandOrControl')
  else if (hasCtrl) mods.push('Control')
  if (hasAlt) mods.push('Alt')
  if (hasShift) mods.push('Shift')
  return [...mods, accelKey].join('+')
}

export const isValidSnapShotChord = (chord: string): boolean => chordToAccelerator(chord) !== null

/** Safe PNG filename for a captured snapshot (e.g. "snapshot-20261214-112233.png"). */
export function formatSnapShotFilename(capturedAt: number, sourceName?: string): string {
  const d = new Date(Number.isFinite(capturedAt) ? capturedAt : Date.now())
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  const slug = (sourceName ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  return slug ? `snapshot-${slug}-${stamp}.png` : `snapshot-${stamp}.png`
}
