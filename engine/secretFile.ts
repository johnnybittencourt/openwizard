// Secrets we keep ourselves (connector tokens, API keys pasted in the app, links into other people's shares): owner-only,
// atomic, and sealed with AES-256-GCM when the desktop hands the engine a key the operating system's keychain protects
// (desktop/main.cjs secretKey()). A server has no keychain: there the owner-only data folder and file mode protect them.
// Provider logins are not here: each CLI keeps its own, and the app never reads them.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import { markLost, mayWrite, readKept, setAside, writeDurable } from './durable.js'

const SEALED = 'ow-sealed:1:'
let key: Buffer | null = null

/** This engine's key (32 bytes), or null for none. main.ts sets it from what the desktop gave, once, at start. */
export function useSecretKey(k: Buffer | null): void {
  if (k && k.length !== 32) throw new Error('secret key must be 32 bytes')
  key = k
}

export const isSealed = (text: string): boolean => text.startsWith(SEALED)

/** Sealed text when there is a key, else the text as is. */
export function seal(text: string, k: Buffer | null = key): string {
  if (!k) return text
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', k, iv)
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
  return SEALED + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64')
}

/** The plain text; null when it is sealed and this key cannot open it (none, or another one). Plain text passes as is. */
export function unseal(text: string, k: Buffer | null = key): string | null {
  if (!isSealed(text)) return text
  if (!k) return null
  try {
    const raw = Buffer.from(text.slice(SEALED.length), 'base64')
    const d = createDecipheriv('aes-256-gcm', k, raw.subarray(0, 12))
    d.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
  } catch {
    return null
  }
}

/** A secrets file's text (JSON); undefined when it is missing, damaged (then set aside, durable.ts), or sealed with a key
 *  this engine does not have. With another key (the keychain was reset) the person is told; the file waits for that key. */
export const readSecretFile = (file: string): string | undefined => readKept(file, (raw) => {
  const text = unseal(raw)
  if (text === null && key) markLost(file)
  return text
})

/** Writes a secrets file whole, owner-only (0o600), sealed when there is a key. A file that does not open is never
 *  overwritten: sealed and no key here, the write is refused ('secrets_locked': the desktop that sealed it still opens it);
 *  damaged, or sealed with another key, it is kept aside as <name>.unreadable-<time>. */
export function writeSecretFile(file: string, text: string, now = Date.now()): void {
  mayWrite(file)
  if (readSecretFile(file) === undefined) { // a damaged one is set aside by now
    mayWrite(file)
    if (fs.existsSync(file)) {
      if (!key) throw new Error('secrets_locked')
      setAside(file, now)
    }
  }
  writeDurable(file, seal(text), 0o600)
}
