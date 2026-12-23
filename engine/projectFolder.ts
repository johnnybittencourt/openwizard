// "Abrir pasta": what the person picked, checked before the command. All of it is asynchronous, so a network share that does
// not answer holds this request only, never the engine.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { Db } from './db.js'
import { longPath } from './gitexec.js'
import type { Project } from './model.js'
import { folderKey, many, within } from './rows.js'

const real = (p: string): Promise<string | null> => fs.realpath(p).catch(() => null)
const idOf = (p: string): Promise<string | null> => fs.stat(p, { bigint: true }).then((s) => `${s.dev}:${s.ino}`, () => null)

/** The home folder or one above it. By file id too: this computer's own share keeps its network path. */
async function holdsHome(at: string): Promise<boolean> {
  const home = (await real(os.homedir())) ?? os.homedir()
  if (within(os.homedir(), at) || within(home, at)) return true
  const id = await idOf(at)
  for (let d = home; ; d = path.dirname(d)) {
    if (id && id === (await idOf(d))) return true
    if (d === path.dirname(d)) return false
  }
}

/** The folder as project.create takes it, or why it cannot be a project. A folder that is already one, through any link, short
 *  name or drive letter, comes back as that project's own path. A drive or the home folder is refused: the file index walks it all. */
export async function projectFolder(db: Db, raw: string): Promise<{ folder: string; name: string } | { error: string }> {
  if (!path.isAbsolute(raw)) return { error: 'folder_relative' }
  const at = await real(path.resolve(raw))
  const st = at && (await fs.stat(at).catch(() => null))
  if (!at || !st) return { error: 'folder_missing' }
  if (!st.isDirectory()) return { error: 'folder_file' }
  if (path.parse(at).root === at) return { error: 'folder_root' }
  if (await holdsHome(at)) return { error: 'folder_home' }
  const folder = longPath(path.resolve(raw), at)
  const name = path.basename(folder) || path.basename(at) // a drive letter made for a folder has no name of its own
  const projects = many<Project>(db, 'SELECT * FROM projects')
  if (projects.some((x) => folderKey(x.folder) === folderKey(folder))) return { folder, name }
  // ponytail: a project whose disk takes over 2 s to answer is taken as another folder.
  const late = new Promise<null>((r) => setTimeout(r, 2000, null).unref())
  const reals = await Promise.all(projects.map((x) => Promise.race([real(x.folder), late])))
  const same = projects.find((_, i) => reals[i] && folderKey(reals[i]!) === folderKey(at))
  return { folder: same?.folder ?? folder, name }
}
