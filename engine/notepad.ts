// The private notepad of a chat, on disk. Apart from explorer.ts so the store can use it without loading the HTTP layer.
import fs from 'node:fs'
import path from 'node:path'
import { writeDurable } from './durable.js'

export const MAX_NOTEPAD = 200_000
const notepadPath = (dataDir: string, id: string) => path.join(dataDir, 'notepads', `${id}.txt`)

export function readNotepad(dataDir: string, id: string): string {
  try {
    return fs.readFileSync(notepadPath(dataDir, id), 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw e
  }
}

/** False when the text is over MAX_NOTEPAD: nothing is written. */
export function saveNotepad(dataDir: string, id: string, text: string): boolean {
  if (Buffer.byteLength(text, 'utf8') > MAX_NOTEPAD) return false
  writeDurable(notepadPath(dataDir, id), text)
  return true
}
