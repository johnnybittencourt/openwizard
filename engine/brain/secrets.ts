// Path containment for the Second Brain; what looks like a secret is in shared/secrets.ts (the message box asks too).
import path from 'node:path'

export * from '../../shared/secrets.js'

const norm = (s: string): string => (process.platform === 'win32' ? path.resolve(s).toLowerCase() : path.resolve(s))
export function isInside(p: string, root: string): boolean {
  const a = norm(p)
  const r = norm(root)
  return a === r || a.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}
