// What the engine itself says to a person or an AI, in the app's language.
import { format, resolveLang, type Key, type Lang, type Vars } from '../shared/i18n/index.js'

// ponytail: one language per process, the last engine started (the app runs one); hand `lang` to the callers if two ever share one.
let current = (): Lang => 'pt-BR'
export const sayIn = (lang: () => Lang): void => void (current = lang)
export function sayLang(): Lang {
  try {
    return current()
  } catch {
    return 'pt-BR' // that engine is closed
  }
}
export const say = (key: Key, vars?: Vars): string => format(sayLang(), key, vars)
/** For the terminal and for a start that fails: no app is open to ask, so the computer's language. */
export const tell = (key: Key, vars?: Vars): string => format(resolveLang([Intl.DateTimeFormat().resolvedOptions().locale]), key, vars)
