import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chordToAccelerator, DEFAULT_SNAPSHOT_SHORTCUT, formatSnapShotFilename, isValidSnapShotChord } from './snapshots.js'

test('chordToAccelerator maps chords to Electron accelerators and rejects unsafe or unknown chords', () => {
  assert.equal(chordToAccelerator(DEFAULT_SNAPSHOT_SHORTCUT), 'CommandOrControl+Shift+2')
  assert.equal(chordToAccelerator('mod+alt+s'), 'CommandOrControl+Alt+S')
  assert.equal(chordToAccelerator('alt+f12'), 'Alt+F12')
  assert.equal(chordToAccelerator('mod+space'), 'CommandOrControl+Space')
  assert.equal(chordToAccelerator('mod++'), 'CommandOrControl+Plus')
  assert.equal(chordToAccelerator('ctrl+shift+['), 'Control+Shift+[')
  assert.equal(chordToAccelerator('shift+a'), null, 'shift alone is not a global shortcut')
  assert.equal(chordToAccelerator('a'), null, 'bare key is rejected')
  assert.equal(chordToAccelerator('mod+'), null, 'missing key is rejected')
  assert.equal(chordToAccelerator('meta+x'), null, 'unknown modifier is rejected')
  assert.equal(chordToAccelerator(''), null)
  assert.equal(isValidSnapShotChord('mod+shift+2'), true)
  assert.equal(isValidSnapShotChord('shift+2'), false)
})

test('formatSnapShotFilename produces safe UTC-stamped PNG names', () => {
  const ts = Date.UTC(2026, 11, 14, 14, 5, 9)
  assert.equal(formatSnapShotFilename(ts), 'snapshot-20261214-140509.png')
  assert.equal(formatSnapShotFilename(ts, 'Tela Principal (1)'), 'snapshot-tela-principal-1-20261214-140509.png')
  assert.equal(formatSnapShotFilename(ts, '   !!!   '), 'snapshot-20261214-140509.png')
})
