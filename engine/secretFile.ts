// Secrets we keep ourselves (connector tokens, API keys pasted in the app, links into other people's shares): owner-only,
// atomic, and sealed with AES-256-GCM when the desktop hands the engine a key the operating system's keychain protects
// (desktop/main.cjs secretKey()). A server has no keychain: there the owner-only data folder and file mode protect them.
// Provider logins are not here: each CLI keeps its own, and the app never reads them.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SEALED = 'ow-sealed:1:'
const WIN = process.platform === 'win32'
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

/** A secrets file's text: undefined when it is missing, or sealed with a key this engine does not have. */
export function readSecretFile(file: string): string | undefined {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
  return unseal(text) ?? undefined
}

/** Writes a secrets file atomically, owner-only (0o600), sealed when there is a key. A sealed file this engine cannot open
 *  is never overwritten: without a key the write is refused ('secrets_locked': the desktop that sealed it still opens it);
 *  with another key (the keychain was reset) it is kept aside as <name>.unreadable-<time>. */
export function writeSecretFile(file: string, text: string, now = Date.now()): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  let old: string | undefined
  try {
    old = fs.readFileSync(file, 'utf8')
  } catch { /* none yet */ }
  if (old !== undefined && unseal(old) === null) {
    if (!key) throw new Error('secrets_locked')
    fs.renameSync(file, `${file}.unreadable-${now}`)
  }
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`)
  try {
    fs.writeFileSync(tmp, seal(text), { encoding: 'utf8', mode: 0o600 })
    if (!WIN) fs.chmodSync(tmp, 0o600)
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}
