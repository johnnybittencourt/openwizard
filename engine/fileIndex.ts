// Workspace file index for quick open (Ctrl+P), content search and relative file-link resolution.
// Kept separate from explorer.ts so diff.ts can use it without creating a diff -> explorer -> api -> diff cycle.
import fs from 'node:fs'
import path from 'node:path'
import { SECRET, zsplit } from './checkpoint.js'
import type { Git } from './gitexec.js'

// Folders the index never enters unless Git tracks them (they still show in the tree, where they are opened only on purpose).
const HEAVY = new Set(['.git', 'node_modules', 'dist', 'build', 'out', '.next', '.nuxt', 'target', '.venv', 'venv', '__pycache__', '.cache', 'coverage'])
const MAX_INDEX = 100_000
const CACHE_MS = 5_000

export const isHiddenPath = (rel: string): boolean => SECRET.test(rel) || rel.split('/').some((s) => s.toLowerCase() === '.git')

export type FileIndex = { files: string[]; cut: boolean }
/** git: list a real repository with it (ignored files left out); without it, or outside one, the folder is walked. */
export type FileIndexOpts = { git?: Pick<Git, 'repoOf' | 'run'>; fresh?: boolean; limit?: number }

export const breathe = (): Promise<void> => new Promise((r) => setImmediate(r))

async function walkFiles(top: string, limit: number): Promise<FileIndex> {
  const files: string[] = []
  let cut = false
  let steps = 0
  const walk = async (rel: string): Promise<void> => {
    const list = await fs.promises.readdir(path.join(top, rel), { withFileTypes: true }).catch(() => [])
    for (const e of list) {
      if (cut) return
      if (++steps % 2000 === 0) await breathe()
      const r = rel ? `${rel}/${e.name}` : e.name
      if (isHiddenPath(r)) continue
      if (e.isDirectory()) {
        if (!HEAVY.has(e.name)) await walk(r)
      } else if (e.isFile()) {
        if (files.length >= limit) return void (cut = true)
        files.push(r)
      }
    }
  }
  await walk('')
  return { files, cut }
}

/** null: not a real repository, or Git failed. */
async function gitFiles(top: string, git: NonNullable<FileIndexOpts['git']>, limit: number): Promise<FileIndex | null> {
  try {
    const repo = await git.repoOf(top)
    if ('skip' in repo || repo.shadow) return null
    const o = { cwd: top, timeoutMs: 15_000 }
    const [out, gone] = await Promise.all([
      git.run(['ls-files', '-z', '-t', '-s', '-c', '-o', '--exclude-standard'], { ...o, cut: true }),
      git.run(['diff-files', '-z', '--name-only', '--relative', '--diff-filter=D', '--ignore-submodules=all'], { ...o, noFilters: repo }), // `ls-files -d` takes 9 s for 60,000 files on Windows
    ])
    const text = out.stdout.toString('utf8')
    const files = new Set<string>() // a file in conflict comes three times
    let steps = 0
    // "? path" untracked ("dir/": a repository inside), "S mode sha stage\tpath" left out by a sparse checkout, else tracked:
    // mode 100xxx is a file, the others are links and submodules.
    for (let at = 0, end; (end = text.indexOf('\0', at)) >= 0; at = end + 1) {
      const line = text.slice(at, end)
      if (++steps % 2000 === 0) await breathe()
      const p = line.startsWith('? ') ? line.slice(2) : line.slice(line.indexOf('\t') + 1)
      const file = line[0] === '?' ? !p.endsWith('/') && !p.split('/').slice(0, -1).some((d) => HEAVY.has(d)) : line[0] !== 'S' && line.startsWith(' 100', 1)
      if (file && !isHiddenPath(p)) files.add(p)
    }
    for (const p of zsplit(gone.stdout)) files.delete(p)
    return { files: [...files].slice(0, limit), cut: !!out.cut || files.size > limit }
  } catch {
    return null
  }
}

/** at: when it was ready; Infinity while it is being made, so whoever asks meanwhile waits for the same one. */
const cache = new Map<string, { at: number; index: Promise<FileIndex> }>()

export function fileIndex(top: string, { git, fresh, limit = MAX_INDEX }: FileIndexOpts = {}): Promise<FileIndex> {
  for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS) cache.delete(k)
  const key = `${top}\0${limit}\0${!!git}`
  const had = cache.get(key)
  if (had && (!fresh || had.at === Infinity)) return had.index
  const made = { at: Infinity, index: (async () => (git && (await gitFiles(top, git, limit))) || walkFiles(top, limit))() }
  cache.set(key, made)
  void made.index.finally(() => (made.at = Date.now()))
  return made.index
}
