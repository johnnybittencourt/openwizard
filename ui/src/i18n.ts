import { useCallback } from 'react'
import { format, type Key, type Vars } from '../../shared/i18n/index.js'
import { usePrefs } from './prefs.js'

/** Translator bound to the current language; components re-render when it changes. */
export function useT(): (key: Key, vars?: Vars) => string {
  const { lang } = usePrefs()
  return useCallback((key: Key, vars?: Vars) => format(lang, key, vars), [lang])
}
