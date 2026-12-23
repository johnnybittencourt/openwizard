// Text typed in an editor and not saved yet, kept per key until it is saved or thrown away: it survives the editor closing,
// a page change and the app closing (browser storage; a flush at pagehide catches the last keystrokes).
export type Kept = { text: string; rev?: string | undefined /* the saved version it started from */ }

const MAX = 3_000_000 // characters over all drafts: the rest of the browser storage is for chats' drafts and settings
const OLD = 30 * 86_400_000

export function keptTexts(name: string) {
  const prefix = `openwizard.unsaved.${name}.`
  const mem = new Map<string, Kept>()
  const late = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(prefix)) continue
      const d = JSON.parse(localStorage.getItem(k) ?? 'null') as (Kept & { at: number }) | null
      if (d && typeof d.text === 'string' && Date.now() - d.at < OLD) mem.set(k.slice(prefix.length), { text: d.text, rev: d.rev })
      else localStorage.removeItem(k)
    }
  } catch { /* storage blocked: memory only */ }
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    let size = 0
    for (const d of mem.values()) size += d.text.length
    for (const k of late) {
      const d = mem.get(k)
      // ponytail: over the cap or the quota a draft lives in memory only; ask before closing if anyone ever gets there.
      try {
        if (d && size <= MAX) localStorage.setItem(prefix + k, JSON.stringify({ ...d, at: Date.now() }))
        else localStorage.removeItem(prefix + k)
      } catch { /* full */ }
    }
    late.clear()
  }
  const changed = (k: string) => {
    late.add(k)
    timer ??= setTimeout(flush, 400)
  }
  addEventListener('pagehide', flush)
  return {
    flush,
    get: (k: string) => mem.get(k),
    has: (k: string) => mem.has(k),
    set: (k: string, d: Kept) => void (mem.set(k, d), changed(k)),
    delete: (k: string) => void (mem.delete(k) && changed(k)),
  }
}
