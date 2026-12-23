// Conversation tabs: which ones a "close" menu entry takes, and the stack Ctrl/Cmd+Shift+T reopens from.
export type CloseMode = 'others' | 'right' | 'all'

export const closing = (tabs: string[], id: string, mode: CloseMode): string[] => {
  const i = tabs.indexOf(id)
  if (mode === 'all') return [...tabs]
  if (i < 0) return []
  return mode === 'others' ? tabs.filter((x) => x !== id) : tabs.slice(i + 1)
}

/** Most recently closed last, each id once, at most `max`. */
export const pushClosed = (stack: string[], ids: string[], max = 20): string[] => [...stack.filter((x) => !ids.includes(x)), ...ids].slice(-max)

/** The newest closed id `ok` accepts (gone or already open ones are dropped on the way), and what is left. */
export function popClosed(stack: string[], ok: (id: string) => boolean): { id: string | null; stack: string[] } {
  const rest = [...stack]
  while (rest.length) {
    const id = rest.pop()!
    if (ok(id)) return { id, stack: rest }
  }
  return { id: null, stack: rest }
}
