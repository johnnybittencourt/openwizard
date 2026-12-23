import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

test('licenses.txt carries every direct dependency and credit; a license we may not ship is refused', async () => {
  const { allowed, licensesText } = (await import(pathToFileURL(path.join(root, 'scripts', 'licenses.mjs')).href)) as
    { allowed(spdx?: string): boolean; licensesText(root: string): string }
  const text = licensesText(root)
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
  const missing = Object.keys(dependencies).filter((name) => !text.split('\n').some((line) => line.startsWith(`${name} `) && line.endsWith(')')))
  assert.deepEqual(missing, [])
  for (const holder of ['T3 Tools Inc.', 'Lovecast Inc.', '2025 opencode', 'Meta Platforms, Inc.', 'Apache License', 'SIL OPEN FONT LICENSE'])
    assert.ok(text.includes(holder), holder)
  assert.deepEqual(['MIT', '(MIT OR GPL-3.0-or-later)', '(Apache-2.0 AND OFL-1.1)'].map(allowed), [true, true, true])
  assert.deepEqual(['GPL-3.0', '(MIT AND AGPL-3.0)', 'PolyForm-Noncommercial-1.0.0', undefined].map(allowed), [false, false, false, false])
})
