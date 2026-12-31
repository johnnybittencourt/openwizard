// Our own secrets at rest: sealed with the keychain's key when there is one, owner-only always, never lost to a missing key.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { lostFiles } from './durable.js'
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

test('a secrets file that is there but does not open is never written over', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-file-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'keys.json')
  const aside = () => fs.readdirSync(dir).filter((f) => f.startsWith('keys.json.unreadable-'))

  // Full of zeros, as a power cut leaves it: set aside at the first look, and the person is told.
  fs.writeFileSync(file, Buffer.alloc(64))
  assert.deepEqual(lostFiles(dir), [])
  assert.equal(readSecretFile(file), undefined)
  assert.deepEqual([aside().length, fs.existsSync(file), lostFiles(dir)], [1, false, ['keys.json']])
  assert.equal(fs.readFileSync(path.join(dir, aside()[0]!)).length, 64)

  // Cut short, and saved over without a look: the same.
  fs.writeFileSync(file, SECRET.slice(0, 12))
  writeSecretFile(file, '{"b":"2"}', 7)
  assert.equal(readSecretFile(file), '{"b":"2"}')
  assert.deepEqual(aside().map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).filter((x) => x.startsWith('{')), [SECRET.slice(0, 12)])

  // Held by another program while it was read: the save that follows would lose what nobody saw.
  const held = t.mock.method(fs, 'readFileSync', () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) })
  assert.equal(readSecretFile(file), undefined)
  held.mock.restore()
  assert.throws(() => writeSecretFile(file, '{}'), /file_unread/)
  // Held for a moment only: read again, not refused.
  if (process.platform === 'win32') {
    const read = fs.readFileSync
    let n = 0
    const moment = t.mock.method(fs, 'readFileSync', (...a: Parameters<typeof fs.readFileSync>) => { if (n++ < 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return read(...a) })
    assert.equal(readSecretFile(file), '{"b":"2"}')
    moment.mock.restore()
  }
  assert.equal(readSecretFile(file), '{"b":"2"}')
  writeSecretFile(file, '{}')
  assert.equal(readSecretFile(file), '{}')
})

test('a secrets file reaches the disk before it takes the place of the old one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-file-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'keys.json')
  const steps: string[] = []
  const write = fs.writeFileSync, rename = fs.renameSync
  t.mock.method(fs, 'writeFileSync', (...a: Parameters<typeof fs.writeFileSync>) => (steps.push((a[2] as { flush?: boolean }).flush ? 'flushed' : 'written'), write(...a)))
  t.mock.method(fs, 'renameSync', (...a: Parameters<typeof fs.renameSync>) => (steps.push('renamed'), rename(...a)))
  writeSecretFile(file, SECRET)
  assert.deepEqual(steps, ['flushed', 'renamed'])
  // The disk refuses: the old one stays, no temp file left.
  t.mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }) })
  assert.throws(() => writeSecretFile(file, '{}'), /full/)
  assert.deepEqual([readSecretFile(file), fs.readdirSync(dir)], [SECRET, ['keys.json']])
})
