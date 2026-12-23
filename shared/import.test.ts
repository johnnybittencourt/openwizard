import assert from 'node:assert/strict'
import test from 'node:test'
import {
  emptyCounts,
  importProgressPercent,
  shouldAutoImport,
  totalImportCounts,
  type ImportDetect,
  type ImportStatus,
} from './import.js'

const foundDetect = (overrides: Partial<ImportDetect> = {}): ImportDetect => ({
  found: true,
  path: '/home/user/.t3/userdata',
  counts: { ...emptyCounts(), projects: 1, chats: 2 },
  warnings: [],
  importedBefore: false,
  ...overrides,
})

const idleStatus: ImportStatus = { phase: 'idle', step: '', done: 0, total: 0 }

test('shouldAutoImport triggers only on first launch with unimported production data', () => {
  assert.equal(shouldAutoImport(foundDetect(), idleStatus, false), true)
  assert.equal(shouldAutoImport(foundDetect(), null, false), true)
  assert.equal(shouldAutoImport(null, idleStatus, false), false)
  assert.equal(shouldAutoImport(foundDetect({ found: false }), idleStatus, false), false)
  assert.equal(shouldAutoImport(foundDetect({ importedBefore: true }), idleStatus, false), false)
  assert.equal(shouldAutoImport(foundDetect({ counts: emptyCounts() }), idleStatus, false), false)
  assert.equal(shouldAutoImport(foundDetect(), idleStatus, true), false)
  assert.equal(shouldAutoImport(foundDetect(), { phase: 'running', step: 'chats', done: 1, total: 5 }, false), false)
  assert.equal(shouldAutoImport(foundDetect(), { phase: 'done', step: '', done: 5, total: 5 }, false), false)
  assert.equal(shouldAutoImport(foundDetect(), { phase: 'error', step: 'chats', done: 1, total: 5, error: 'boom' }, false), false)
})

test('importProgressPercent clamps to 0..100 and handles empty totals', () => {
  assert.equal(importProgressPercent(null), 0)
  assert.equal(importProgressPercent(idleStatus), 0)
  assert.equal(importProgressPercent({ phase: 'running', step: 'chats', done: 3, total: 10 }), 30)
  assert.equal(importProgressPercent({ phase: 'running', step: 'chats', done: 12, total: 10 }), 100)
  assert.equal(importProgressPercent({ phase: 'running', step: 'chats', done: -2, total: 10 }), 0)
  assert.equal(totalImportCounts({ ...emptyCounts(), projects: 2, notes: 3 }), 5)
})
