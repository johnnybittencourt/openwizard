// "Formato de hora" of the Settings: 12-hour, 24-hour, or what the language's locale does. Every clock time the app writes goes through here.
import { clockStyle } from '../../shared/chat/rows.js'

/** Intl's hour12 option for the setting; undefined = the locale decides (settingsStore keeps it current). */
export const hour12 = (): boolean | undefined => clockStyle.hour12

export const formatClock = (at: number, lang: string, seconds = false): string =>
  new Date(at).toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit', ...(seconds && { second: '2-digit' }), hour12: hour12() })

/** A date-and-time (or just time, today) with the same hour cycle. */
export const formatStamp = (at: number, lang: string, opts: Intl.DateTimeFormatOptions): string =>
  new Date(at).toLocaleString(lang, { ...opts, hour12: hour12() })
