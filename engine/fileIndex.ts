// Plain workspace file index for quick open (Ctrl+P) and relative file-link resolution.
// Kept separate from explorer.ts so diff.ts can use it without creating a diff -> explorer -> api -> diff cycle.
import fs from 'node:fs'
import path from 'node:path'
import { SECRET } from './checkpoint.js'

// Folders the index never walks (they still show in the tree, where they are opened only on purpose).
const HEAVY = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', 'target', '.venv', 'venv', '__pycache__', '.cache', 'coverage'])
const MAX_INDEX = 20_000

export const isHiddenPath = (rel: string): boolean => SECRET.test(rel) || rel.split('/').some((s) => s.toLowerCase() === '.git')

// ponytail: a plain walk, cached a few seconds per root; capped at MAX_INDEX files (the reply says when it was cut).
const indexCache = new Map<string, { at: number; files: string[]; cut: boolean }>()

export function fileIndex(top: string, now = Date.now(), fresh = false): { files: string[]; cut: boolean } {
  const hit = fresh ? undefined : indexCache.get(top)
  if (hit && now - hit.at < 5000) return hit
  const files: string[] = []
  let cut = false
  const walk = (rel: string) => {
    let list: fs.Dirent[]
    try {
      list = fs.readdirSync(path.join(top, rel), { withFileTypes: true })
    } catch {
      return
    }
    for (const e of list) {
      if (files.length >= MAX_INDEX) return void (cut = true)
      const r = rel ? `${rel}/${e.name}` : e.name
      if (isHiddenPath(r)) continue
      if (e.isDirectory()) {
        if (!HEAVY.has(e.name)) walk(r)
      } else if (e.isFile()) files.push(r)
    }
  }
  walk('')
  const out = { at: now, files, cut }
  indexCache.set(top, out)
  return out
}
