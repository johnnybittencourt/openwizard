// Our own secrets at rest: sealed with the keychain's key when there is one, owner-only always, never lost to a missing key.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isSealed, readSecretFile, seal, unseal, useSecretKey, writeSecretFile } from './secretFile.js'

const SECRET = '{"a1":"sk-segredo-de-verdade-123"}'

test('seal and unseal: a round trip, another key opens nothing, plain text passes as is', () => {
  const k = randomBytes(32)
  const sealed = seal(SECRET, k)
  assert.ok(isSealed(sealed) && !sealed.includes('segredo'))
  assert.notEqual(seal(SECRET, k), sealed, 'a fresh nonce each time')
  assert.equal(unseal(sealed, k), SECRET)
  assert.equal(unseal(sealed, randomBytes(32)), null)
  assert.equal(unseal(sealed, null), null)
  assert.equal(unseal(sealed.slice(0, -4) + 'AAAA', k), null, 'a changed byte never opens')
  assert.equal(seal(SECRET, null), SECRET, 'no key: as is (a server keeps it owner-only)')
  assert.equal(unseal(SECRET, k), SECRET)
  assert.throws(() => useSecretKey(randomBytes(16)))
})

test('secret files: owner-only and atomic; sealed with a key; a sealed file is never lost to a missing or new key', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-file-'))
  t.after(() => {
    useSecretKey(null)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const file = path.join(dir, 'keys.json')

  // No key (a server): plain, 0o600 on POSIX.
  useSecretKey(null)
  writeSecretFile(file, SECRET)
  assert.equal(fs.readFileSync(file, 'utf8'), SECRET)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(readSecretFile(path.join(dir, 'missing.json')), undefined)

  // The desktop's key: the next write seals it; the file never holds the secret in the clear.
  const k = randomBytes(32)
  useSecretKey(k)
  assert.equal(readSecretFile(file), SECRET, 'an older plain file still reads')
  writeSecretFile(file, SECRET)
  assert.ok(isSealed(fs.readFileSync(file, 'utf8')) && !fs.readFileSync(file, 'utf8').includes('segredo'))
  assert.equal(readSecretFile(file), SECRET)
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(fs.readdirSync(dir), ['keys.json'], 'no temp file left behind')

  // Without the key (the same data folder from a server command): reads nothing, writes refused, the file untouched.
  const sealed = fs.readFileSync(file, 'utf8')
  useSecretKey(null)
  assert.equal(readSecretFile(file), undefined)
  assert.throws(() => writeSecretFile(file, '{}'), /secrets_locked/)
  assert.equal(fs.readFileSync(file, 'utf8'), sealed)

  // A new key (the keychain was reset): the unreadable file is kept aside, the new one written.
  useSecretKey(randomBytes(32))
  writeSecretFile(file, '{}', 42)
  assert.equal(readSecretFile(file), '{}')
  assert.equal(fs.readFileSync(path.join(dir, 'keys.json.unreadable-42'), 'utf8'), sealed)
  assert.equal(unseal(sealed, k), SECRET, 'and the old key still opens what was kept')
})
