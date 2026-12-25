// Window shortcuts the person can change (Configurações → Atalhos). A chord is "mod+shift+d": mod is Ctrl, or Cmd on a Mac.
// Defaults follow production (with contexts: nothing fires inside the code editor or a terminal).
export type KeyCommand =
  | 'toggleSidebar' | 'toggleThreadPanel' | 'toggleTerminal' | 'toggleRightPanel' | 'back' | 'forward' | 'quickOpen' | 'projectSearch' | 'usage' | 'reopenTab'
  | 'newChat' | 'splitChat' | 'find' | 'prevConv' | 'nextConv' | 'copyConvRef' | 'pinConv' | 'settle' | 'undo' | 'steerQueued' | 'editQueued'
  | 'modelPicker' | 'accessMode' | 'effort'
  | 'changes'
  | 'pickTheme' | 'cycleAppearance'

/** Where a shortcut fires. Nothing fires inside the code editor (.monaco-editor) or a terminal. */
export type KeyContext = 'app' | 'nonEditable' | 'composer'

/** Area in Configurações → Atalhos. */
export type KeyGroup = 'navigation' | 'threads' | 'composer' | 'diff' | 'appearance'

export const KEY_GROUPS: readonly KeyGroup[] = ['navigation', 'threads', 'composer', 'diff', 'appearance']

export const KEY_COMMANDS: readonly KeyCommand[] = [
  'toggleSidebar', 'toggleThreadPanel', 'toggleTerminal', 'toggleRightPanel', 'back', 'forward', 'quickOpen', 'projectSearch', 'usage', 'reopenTab',
  'newChat', 'splitChat', 'find', 'prevConv', 'nextConv', 'copyConvRef', 'pinConv', 'settle', 'undo', 'steerQueued', 'editQueued',
  'modelPicker', 'accessMode', 'effort',
  'changes',
  'pickTheme', 'cycleAppearance',
]

export const DEFAULT_CHORDS: Readonly<Record<KeyCommand, string>> = {
  toggleSidebar: 'mod+b',
  toggleThreadPanel: 'mod+shift+b',
  toggleTerminal: 'mod+j',
  toggleRightPanel: 'mod+alt+b',
  back: 'mod+[',
  forward: 'mod+]',
  quickOpen: 'mod+p',
  projectSearch: 'mod+shift+f',
  usage: 'mod+u',
  reopenTab: 'mod+shift+t',
  newChat: 'mod+n',
  splitChat: 'mod+\\',
  find: 'mod+f',
  prevConv: 'mod+shift+[',
  nextConv: 'mod+shift+]',
  copyConvRef: 'mod+shift+c',
  pinConv: 'mod+shift+p',
  settle: 'mod+shift+s',
  undo: 'mod+z',
  steerQueued: 'mod+shift+enter',
  editQueued: 'alt+arrowup',
  modelPicker: 'mod+shift+m',
  accessMode: 'mod+shift+a',
  effort: 'mod+shift+e',
  changes: 'mod+d',
  pickTheme: 'mod+alt+a',
  cycleAppearance: 'mod+alt+shift+a',
}

export const KEY_CONTEXT: Readonly<Record<KeyCommand, KeyContext>> = {
  toggleSidebar: 'app',
  toggleThreadPanel: 'app',
  toggleTerminal: 'app',
  toggleRightPanel: 'app',
  back: 'app',
  forward: 'app',
  quickOpen: 'app',
  projectSearch: 'app',
  usage: 'app',
  reopenTab: 'app',
  newChat: 'app',
  splitChat: 'app',
  find: 'app',
  prevConv: 'app',
  nextConv: 'app',
  copyConvRef: 'app',
  pinConv: 'app',
  settle: 'app',
  undo: 'nonEditable',
  steerQueued: 'app',
  editQueued: 'composer',
  modelPicker: 'app',
  accessMode: 'app',
  effort: 'app',
  changes: 'nonEditable',
  pickTheme: 'app',
  cycleAppearance: 'app',
}

export const KEY_GROUP: Readonly<Record<KeyCommand, KeyGroup>> = {
  toggleSidebar: 'navigation',
  toggleThreadPanel: 'navigation',
  toggleTerminal: 'navigation',
  toggleRightPanel: 'navigation',
  back: 'navigation',
  forward: 'navigation',
  quickOpen: 'navigation',
  projectSearch: 'navigation',
  usage: 'navigation',
  reopenTab: 'navigation',
  newChat: 'threads',
  splitChat: 'threads',
  find: 'threads',
  prevConv: 'threads',
  nextConv: 'threads',
  copyConvRef: 'threads',
  pinConv: 'threads',
  settle: 'threads',
  undo: 'threads',
  steerQueued: 'threads',
  editQueued: 'threads',
  modelPicker: 'composer',
  accessMode: 'composer',
  effort: 'composer',
  changes: 'diff',
  pickTheme: 'appearance',
  cycleAppearance: 'appearance',
}

export type KeyEventLike = { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }
const MODIFIER_KEYS = new Set(['Control', 'Meta', 'Shift', 'Alt', 'AltGraph', 'OS'])
const US_SHIFTED: Readonly<Record<string, string>> = {
  '{': '[', '}': ']', '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6',
  '&': '7', '*': '8', '(': '9', ')': '0', '~': '`', '_': '-', '+': '=', '|': '\\',
  ':': ';', '"': "'", '<': ',', '>': '.', '?': '/',
}
const CODE_KEYS: Readonly<Record<string, string>> = {
  Backquote: '`', Backslash: '\\', BracketLeft: '[', BracketRight: ']', Comma: ',',
  Equal: '=', Minus: '-', Period: '.', Quote: "'", Semicolon: ';', Slash: '/',
}
const KEY_LABELS: Readonly<Record<string, string>> = {
  arrowup: '↑', arrowdown: '↓', arrowleft: '←', arrowright: '→', enter: 'Enter', escape: 'Esc', space: 'Space', backspace: '⌫', delete: 'Del',
}

function keyFromEvent(e: KeyEventLike): string | null {
  const raw = e.key.toLowerCase()
  if (raw === ' ') return 'space'
  if (e.shiftKey && raw in US_SHIFTED) return US_SHIFTED[raw]!
  // ASCII symbols and named keys follow the active keyboard layout (US, ABNT2, etc.).
  if (/^[\x21-\x7e]$/.test(raw) || (raw.length > 1 && raw !== 'dead' && raw !== 'unidentified' && raw !== 'process')) return raw
  // Mac Option+key yields non-ASCII glyphs (e.g. Option+A → "å") or Dead keys: recover the base key from physical code.
  if (e.code) {
    const letter = /^Key([A-Z])$/.exec(e.code)?.[1]
    if (letter) return letter.toLowerCase()
    const digit = /^Digit([0-9])$/.exec(e.code)?.[1]
    if (digit) return digit
    const sym = CODE_KEYS[e.code]
    if (sym) return sym
  }
  return null
}

/** Whether the event is a bare modifier key (ignored while recording a shortcut). */
export const isModifierKey = (key: string): boolean => MODIFIER_KEYS.has(key)

const IS_MAC = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '')

/** The chord an event is, or null for a bare modifier or a key without Ctrl/Alt/Cmd (typing must never be a shortcut). Ctrl on a
 *  Mac edits text (Ctrl+N is the next line) and the Windows key is the system's: with either held it is no chord of ours. */
export function chordFromEvent(e: KeyEventLike, mac = IS_MAC): string | null {
  if (mac ? e.ctrlKey : e.metaKey) return null
  if (MODIFIER_KEYS.has(e.key) || !(e.ctrlKey || e.metaKey || e.altKey)) return null
  const key = keyFromEvent(e)
  if (!key) return null
  return [e.ctrlKey || e.metaKey ? 'mod' : '', e.altKey ? 'alt' : '', e.shiftKey ? 'shift' : '', key].filter(Boolean).join('+')
}

export const matchChord = (e: KeyEventLike, chord: string, mac = IS_MAC): boolean => chordFromEvent(e, mac) === chord

/** Individual keycap labels for a chord (e.g. ['Ctrl', 'Shift', 'T'] or ['⌘', '⇧', 'T']). */
export function chordParts(chord: string, mac: boolean): string[] {
  const parts = chord.split('+')
  // A literal "+" chord ends with "+"; recover it when split produced two trailing empties.
  if (parts.length >= 2 && parts.at(-1) === '' && parts.at(-2) === '') {
    parts.pop()
    parts[parts.length - 1] = '+'
  }
  const key = parts.pop() ?? ''
  const label = KEY_LABELS[key] ?? (key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1))
  const mods = parts.map((p) => (mac ? { mod: '⌘', alt: '⌥', shift: '⇧' }[p] : { mod: 'Ctrl', alt: 'Alt', shift: 'Shift' }[p]) ?? p)
  return [...mods, label]
}

/** "Ctrl+Shift+T", or "⌘⇧T" on a Mac. */
export function formatChord(chord: string, mac: boolean): string {
  const parts = chordParts(chord, mac)
  return mac ? parts.join('') : parts.join('+')
}

/** Two contexts overlap when a single keypress can satisfy both ('composer' is editable, so it never overlaps 'nonEditable'). */
export function contextsOverlap(a: KeyContext, b: KeyContext): boolean {
  return a === b || a === 'app' || b === 'app'
}

/** Another command already using the chord in an overlapping context, if any. */
export function chordOwner(chords: Readonly<Record<KeyCommand, string>>, chord: string, except: KeyCommand): KeyCommand | null {
  const ctx = KEY_CONTEXT[except]
  return KEY_COMMANDS.find((c) => c !== except && chords[c] === chord && contextsOverlap(KEY_CONTEXT[c], ctx)) ?? null
}

/** Pairs of commands whose chords collide in an overlapping context (empty when every shortcut is unambiguous). */
export function chordCollisions(chords: Readonly<Record<KeyCommand, string>>): [KeyCommand, KeyCommand][] {
  const out: [KeyCommand, KeyCommand][] = []
  for (let i = 0; i < KEY_COMMANDS.length; i++) {
    const a = KEY_COMMANDS[i]!
    for (let j = i + 1; j < KEY_COMMANDS.length; j++) {
      const b = KEY_COMMANDS[j]!
      if (chords[a] === chords[b] && contextsOverlap(KEY_CONTEXT[a], KEY_CONTEXT[b])) out.push([a, b])
    }
  }
  return out
}

/** Chords the app, the text boxes or the window already use for something fixed: never a shortcut of one's own. */
const FIXED = new Set(['c', 'x', 'v', 'a', 'k', 'w', 's', 'y', 'enter', 'backspace', '=', '+', '-', '0', 'shift+v', 'shift+z', 'shift+i', 'shift+='].map((k) => `mod+${k}`))
export const isFixedChord = (chord: string): boolean => FIXED.has(chord)

/** Stored overrides over the defaults; anything stored for an unknown command or not shaped like a chord is dropped. */
export function resolveChords(stored: unknown): Record<KeyCommand, string> {
  const o = typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {}
  return Object.fromEntries(KEY_COMMANDS.map((c) => [c, typeof o[c] === 'string' && /^(mod\+)?(alt\+)?(shift\+)?[^+]+$|^.+\+\+$/.test(o[c]) && !isFixedChord(o[c]) ? o[c] : DEFAULT_CHORDS[c]])) as Record<KeyCommand, string>
}
