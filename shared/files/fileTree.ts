// Pure helpers for the project explorer: the composer mention a dragged row carries, and the open folders kept per
// project across restarts (ported from production's fileTreeDragMention / fileTreeExpansion).

/** "[name](path)" for a project-relative path, the same link a reply uses (destination percent-encoded). */
export function mentionFromTreePath(treePath: string): string | null {
  const rel = treePath.replace(/\/+$/, '')
  if (!rel) return null
  const name = rel.slice(rel.lastIndexOf('/') + 1).replaceAll('\\', '\\\\').replaceAll('[', '\\[').replaceAll(']', '\\]')
  const dest = encodeURI(rel).replaceAll('(', '%28').replaceAll(')', '%29').replaceAll('#', '%23').replaceAll('?', '%3F')
  return `[${name}](${dest})`
}

type Store = { getItem(k: string): string | null; setItem(k: string, v: string): void }
export const OPEN_DIRS_KEY = 'openwizard.fileTreeOpenDirs'
// Most recent root first, capped so worktrees and chats that come and go do not grow storage.
const MAX_ROOTS = 20
type Stored = { root: string; paths: string[] }[]

function readAll(s: Store): Stored {
  try {
    const v = JSON.parse(s.getItem(OPEN_DIRS_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((e): e is Stored[number] => typeof e?.root === 'string' && Array.isArray(e.paths)) : []
  } catch {
    return []
  }
}

export function readOpenDirs(s: Store, root: string): string[] {
  return readAll(s).find((e) => e.root === root)?.paths.filter((p) => typeof p === 'string') ?? []
}

export function writeOpenDirs(s: Store, root: string, paths: readonly string[]): void {
  const others = readAll(s).filter((e) => e.root !== root)
  const next = paths.length ? [{ root, paths: [...paths] }, ...others] : others
  try {
    s.setItem(OPEN_DIRS_KEY, JSON.stringify(next.slice(0, MAX_ROOTS)))
  } catch {}
}
