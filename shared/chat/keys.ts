// Composer keys, IME-safe. Shift/Alt+Enter is a newline; a composing IME never sends or picks.
export type KeyLike = { key: string; shiftKey: boolean; altKey: boolean; ctrlKey?: boolean; metaKey?: boolean; isComposing?: boolean
  keyCode?: number }
/** What Enter does while the agent works (Configurações → Conversas); Ctrl/Cmd+Enter does the other one. */
export type EnterMode = 'steer' | 'queue'
export const DEFAULT_ENTER_MODE: EnterMode = 'queue'
export type SendIntent = 'send' | 'steer' | 'queue'
export type SendShortcut = 'enter' | 'mod-enter-multiline' | 'mod-enter'
export const parseSendShortcut = (v: unknown): SendShortcut => (v === 'mod-enter' || v === 'mod-enter-multiline' ? v : 'enter')

/** Primary send action (Send button / form submit): idle sends immediately, busy follows the setting (default: queue). */
export const defaultSendIntent = (busy: boolean, enter: EnterMode = DEFAULT_ENTER_MODE): SendIntent => (busy ? enter : 'send')

const composing = (e: KeyLike) => !!e.isComposing || e.keyCode === 229

export const isSendKey = (e: KeyLike): boolean => e.key === 'Enter' && !e.shiftKey && !e.altKey && !composing(e)

/** Idle: Enter and Ctrl/Cmd+Enter both send. Busy: Enter = the setting, Ctrl/Cmd+Enter = the other. null = not a send key. */
export function sendIntent(e: KeyLike, o: { busy: boolean; enter: EnterMode; shortcut?: SendShortcut; multiline?: boolean }): SendIntent | null {
  if (!isSendKey(e)) return null
  const mod = !!(e.ctrlKey || e.metaKey)
  // Settings → Conversas → Atalho de envio: Ctrl/Cmd+Enter always, or only once the text has more than one line.
  if (o.shortcut === 'mod-enter' || (o.shortcut === 'mod-enter-multiline' && o.multiline)) return mod ? (o.busy ? o.enter : 'send') : null
  if (!o.busy) return 'send'
  return mod === (o.enter === 'steer') ? 'queue' : 'steer'
}

/** Keys 1–9 pick a question option, only with an empty field, no modifier and no composition. */
export function optionKey(e: KeyLike, fieldEmpty: boolean): number | null {
  if (!fieldEmpty || composing(e) || e.altKey || e.ctrlKey || e.metaKey || !/^[1-9]$/.test(e.key)) return null
  return Number(e.key)
}

/** A key that writes text: anything typed in a field, or a letter outside one that is no approval shortcut. */
export const isTypingKey = (e: KeyLike, editable: boolean): boolean =>
  !e.ctrlKey && !e.metaKey && (editable ? e.key.length === 1 || composing(e) : /^\p{L}$/u.test(e.key) && !/^[arc]$/i.test(e.key))

/** What a key does to a waiting approval card. null = the key is not for it; 'ignore' = kept from every card (still held from
 *  the one before, or this one is already sending its answer). A key within a second of typing is part of the text. */
export function approvalKey(e: KeyLike & { repeat?: boolean }, o: { editable: boolean; dialog: boolean; sinceTyped: number
  busy: boolean; refusing: boolean; risky: boolean; chat: boolean }): 'allow' | 'hold' | 'chat' | 'refuse' | 'ignore' | null {
  const k = e.key.toLowerCase()
  if (!/^[arc]$/.test(k) || e.ctrlKey || e.metaKey || e.altKey || composing(e) || o.editable || o.dialog || o.sinceTyped < 1000) return null
  if (e.repeat || o.busy) return 'ignore'
  if (o.refusing) return null
  return k === 'r' ? 'refuse' : k === 'a' ? (o.risky ? 'hold' : 'allow') : o.chat ? 'chat' : null
}
