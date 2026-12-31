// Files of ours that a power cut, a crash or a disk error must not take away: written whole and flushed to the disk before
// they replace the old one. A rename alone is not enough: the new name can reach the disk before the bytes, and the file
// comes back full of zeros. One that is there but does not open is set aside, never overwritten.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const WIN = process.platform === 'win32'

/** Windows: an antivirus or a backup holding the file for a moment refuses the rename, or the read. A few tries, 150 ms at most. */
function insist<T>(act: () => T): T {
  for (let n = 1; ; n++)
    try {
      return act()
    } catch (e) {
      if (!WIN || n > 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n * 10)
    }
}

/** Temp file beside it, flushed, renamed over it; on failure the old file stays as it was. `mode`: its permissions (kept
 *  as they are when absent). Each call waits for the disk: for what a person saves, not for a hot path. */
export function writeDurable(file: string, data: string | Uint8Array, mode?: number): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const perm = WIN ? undefined : mode ?? fs.statSync(file, { throwIfNoEntry: false })?.mode
  const tmp = path.join(dir, `.${path.basename(file)}.${randomBytes(4).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tmp, data, { flag: 'wx', flush: true, ...(perm !== undefined && { mode: perm & 0o777 }) })
    if (perm !== undefined) fs.chmodSync(tmp, perm & 0o777) // the umask may have cut it
    insist(() => fs.renameSync(tmp, file))
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
  if (WIN) return // a folder cannot be flushed there
  try {
    const fd = fs.openSync(dir, 'r')
    try {
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
  } catch { /* some file systems refuse it */ }
}

const lost = new Set<string>() // files that did not open, for the person to be told (this run)
const unread = new Set<string>() // files whose last read failed: what is in them is unknown, so nothing is written over it

/** Which files of this data folder did not open in this run, by name. */
export const lostFiles = (dataDir: string): string[] => [...lost].filter((f) => path.dirname(f) === path.resolve(dataDir)).map((f) => path.basename(f))
export const markLost = (file: string): void => void lost.add(path.resolve(file))

/** Moves a file that does not open to <name>.unreadable-<time> and has the person told. */
export function setAside(file: string, now = Date.now()): void {
  insist(() => fs.renameSync(file, `${file}.unreadable-${now}`))
  markLost(file)
}

const isJson = (text: string): boolean => {
  try {
    return JSON.parse(text), true
  } catch {
    return false
  }
}

/** The text of a JSON file of ours; undefined when there is none, or it does not open. A damaged one is set aside.
 *  `open` turns what is on the disk into the text (null: sealed, and not with our key; it stays where it is). */
export function readKept(file: string, open: (raw: string) => string | null = (raw) => raw): string | undefined {
  unread.delete(file)
  try {
    const text = open(insist(() => fs.readFileSync(file, 'utf8')))
    if (text === null) return undefined
    if (isJson(text)) return text
    setAside(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unread.add(file)
  }
  return undefined
}

/** Throws while the last read of the file failed (another program held it): the caller never saw what it would write over. */
export function mayWrite(file: string): void {
  if (unread.has(file)) throw new Error('file_unread')
}
