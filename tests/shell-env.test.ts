import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

type Env = Record<string, string>
const { shellEnv, readMarked } = createRequire(import.meta.url)(path.resolve('desktop/shell-env.cjs')) as {
  shellEnv: (o: { platform: string; env: Env; shells?: string[]; ms?: number }) => Promise<Env>; readMarked: (out: string) => Env }

test('shell env: values are read between their marks, whatever the startup files print', () => {
  assert.deepEqual(readMarked('Welcome!\n__OW_PATH_START__\n/a:/b\n__OW_PATH_END__\n__OW_SSH_AUTH_SOCK_START__\n__OW_SSH_AUTH_SOCK_END__\nbye\n'), { PATH: '/a:/b' })
  assert.deepEqual(readMarked('__OW_PATH_START__\n/cut'), {})
})

test('shell env: an app opened from the Finder gets the terminal\'s PATH; a stuck or missing shell still leaves Homebrew', { skip: process.platform === 'win32' }, async (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-shell-'))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  const shell = (name: string, body: string) => (fs.writeFileSync(path.join(d, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }), path.join(d, name))
  const good = shell('good', 'echo hello; export PATH="/my/node/bin:$PATH"; eval "$2"'), stuck = shell('stuck', 'sleep 60')
  const env = { PATH: '/usr/bin:/bin' }
  assert.equal((await shellEnv({ platform: 'darwin', env, shells: [stuck, good], ms: 1000 })).PATH?.split(':')[0], '/my/node/bin')
  assert.deepEqual(await shellEnv({ platform: 'darwin', env, shells: [path.join(d, 'none')] }), { PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin' })
  assert.deepEqual(await shellEnv({ platform: 'win32', env }), {})
})
