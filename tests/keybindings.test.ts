import assert from 'node:assert/strict'
import { test } from 'node:test'
import { en } from '../shared/i18n/en.js'
import { ptBR } from '../shared/i18n/pt-BR.js'
import { isFixedChord,
  chordCollisions,
  chordFromEvent as chordOn,
  chordOwner,
  chordParts,
  contextsOverlap,
  DEFAULT_CHORDS,
  formatChord,
  isModifierKey,
  KEY_COMMANDS,
  KEY_CONTEXT,
  KEY_GROUP,
  KEY_GROUPS,
  matchChord as matchOn,
  resolveChords,
  type KeyEventLike,
} from '../shared/keybindings.js'

// Off a Mac unless a test says otherwise: the default follows the computer that runs it.
const chordFromEvent = (e: KeyEventLike) => chordOn(e, false)
const matchChord = (e: KeyEventLike, chord: string) => matchOn(e, chord, e.metaKey)
const ev = (key: string, o: { code?: string; ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {}) => ({
  key,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  altKey: false,
  ...o,
})

test('a chord needs Ctrl, Alt or Cmd; "mod" is Cmd on a Mac and Ctrl elsewhere; bare modifiers are nothing', () => {
  assert.equal(chordFromEvent(ev('D', { ctrlKey: true })), 'mod+d')
  assert.equal(chordOn(ev('t', { metaKey: true, shiftKey: true }), true), 'mod+shift+t')
  // On a Mac, Ctrl+N, B, P, F and K move the cursor or cut the line; elsewhere the Windows key is the system's.
  assert.equal(chordOn(ev('n', { ctrlKey: true }), true), null)
  assert.equal(chordOn(ev('n', { metaKey: true }), true), 'mod+n')
  assert.equal(chordOn(ev('n', { metaKey: true }), false), null)
  assert.equal(chordFromEvent(ev('x', { altKey: true })), 'alt+x')
  assert.equal(chordFromEvent(ev('a')), null)
  assert.equal(chordFromEvent(ev('Shift', { shiftKey: true })), null)
  assert.equal(chordFromEvent(ev('Control', { ctrlKey: true })), null)
  assert.ok(isModifierKey('Shift') && isModifierKey('Control') && !isModifierKey('a'))
  assert.ok(matchChord(ev('p', { ctrlKey: true }), DEFAULT_CHORDS.quickOpen) && !matchChord(ev('p', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.quickOpen))
})

test('stored chords override the defaults per command; junk falls back; owners and labels', () => {
  assert.deepEqual(resolveChords({ find: 'alt+g', changes: 5, nope: 'mod+z' }), { ...DEFAULT_CHORDS, find: 'alt+g' })
  assert.deepEqual(resolveChords(null), DEFAULT_CHORDS)
  assert.equal(chordOwner(DEFAULT_CHORDS, 'mod+f', 'changes'), 'find')
  assert.equal(chordOwner(DEFAULT_CHORDS, 'mod+f', 'find'), null)
  assert.equal(formatChord('mod+shift+t', false), 'Ctrl+Shift+T')
  assert.equal(formatChord('mod+shift+t', true), '⌘⇧T')
  assert.equal(formatChord('alt+arrowup', false), 'Alt+↑')
  assert.equal(formatChord('alt+arrowup', true), '⌥↑')
  assert.equal(formatChord('mod+shift+enter', false), 'Ctrl+Shift+Enter')
  assert.deepEqual(chordParts('mod+alt+shift+a', false), ['Ctrl', 'Alt', 'Shift', 'A'])
  assert.equal(DEFAULT_CHORDS.toggleSidebar, 'mod+b')
  assert.ok(matchChord(ev('b', { ctrlKey: true }), DEFAULT_CHORDS.toggleSidebar))
  assert.equal(DEFAULT_CHORDS.toggleThreadPanel, 'mod+shift+b')
  assert.ok(matchChord(ev('B', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.toggleThreadPanel))
  assert.equal(DEFAULT_CHORDS.toggleTerminal, 'mod+j')
  assert.ok(matchChord(ev('j', { ctrlKey: true }), DEFAULT_CHORDS.toggleTerminal))
  assert.equal(DEFAULT_CHORDS.toggleRightPanel, 'mod+alt+b')
  assert.ok(matchChord(ev('b', { ctrlKey: true, altKey: true }), DEFAULT_CHORDS.toggleRightPanel))
  assert.equal(DEFAULT_CHORDS.splitChat, 'mod+\\')
  assert.ok(matchChord(ev('\\', { ctrlKey: true }), DEFAULT_CHORDS.splitChat))
})

test('production defaults: navigation, composer menus, queue, appearance and layout-safe keys', () => {
  assert.ok(matchChord(ev('n', { ctrlKey: true }), DEFAULT_CHORDS.newChat) && matchChord(ev('u', { metaKey: true }), DEFAULT_CHORDS.usage))
  assert.ok(matchChord(ev('[', { ctrlKey: true }), DEFAULT_CHORDS.back) && matchChord(ev(']', { ctrlKey: true }), DEFAULT_CHORDS.forward))
  // ABNT2 puts "[" on physical BracketRight and "]" on Backslash: layout characters win over US physical codes.
  assert.ok(matchChord(ev('[', { ctrlKey: true, code: 'BracketRight' }), DEFAULT_CHORDS.back))
  assert.ok(matchChord(ev(']', { ctrlKey: true, code: 'Backslash' }), DEFAULT_CHORDS.forward))
  // Shift+[ produces "{" on US and ABNT2 layouts.
  assert.ok(matchChord(ev('{', { ctrlKey: true, shiftKey: true, code: 'BracketLeft' }), DEFAULT_CHORDS.prevConv))
  assert.ok(matchChord(ev('}', { ctrlKey: true, shiftKey: true, code: 'BracketRight' }), DEFAULT_CHORDS.nextConv))
  assert.ok(matchChord(ev('[', { metaKey: true, shiftKey: true }), DEFAULT_CHORDS.prevConv))
  assert.ok(matchChord(ev(']', { metaKey: true, shiftKey: true }), DEFAULT_CHORDS.nextConv))
  // Composer pickers, conversation actions, project search, queue and undo.
  assert.ok(matchChord(ev('M', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.modelPicker))
  assert.ok(matchChord(ev('A', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.accessMode))
  assert.ok(matchChord(ev('E', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.effort))
  assert.ok(matchChord(ev('C', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.copyConvRef))
  assert.ok(matchChord(ev('P', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.pinConv))
  assert.ok(matchChord(ev('F', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.projectSearch))
  assert.ok(matchChord(ev('Enter', { ctrlKey: true, shiftKey: true }), DEFAULT_CHORDS.steerQueued))
  assert.ok(matchChord(ev('ArrowUp', { altKey: true }), DEFAULT_CHORDS.editQueued))
  assert.ok(matchChord(ev('z', { ctrlKey: true }), DEFAULT_CHORDS.undo))
  // Theme and appearance cycling (including macOS Option+A -> "å" with physical KeyA).
  assert.ok(matchChord(ev('a', { ctrlKey: true, altKey: true }), DEFAULT_CHORDS.pickTheme))
  assert.ok(matchChord(ev('å', { metaKey: true, altKey: true, code: 'KeyA' }), DEFAULT_CHORDS.pickTheme))
  assert.ok(matchChord(ev('A', { ctrlKey: true, altKey: true, shiftKey: true }), DEFAULT_CHORDS.cycleAppearance))
  assert.ok(matchChord(ev('Å', { metaKey: true, altKey: true, shiftKey: true, code: 'KeyA' }), DEFAULT_CHORDS.cycleAppearance))
  assert.deepEqual(resolveChords({ back: 'mod+[' }), DEFAULT_CHORDS)
})

test('no two defaults collide in the same context, contexts and groups are complete, every command has pt/en labels', () => {
  assert.deepEqual(chordCollisions(DEFAULT_CHORDS), [])
  const all = Object.values(DEFAULT_CHORDS)
  assert.equal(new Set(all).size, all.length)

  // Context overlap: composer (editable) and nonEditable are disjoint; app overlaps everything.
  assert.equal(contextsOverlap('composer', 'nonEditable'), false)
  assert.equal(contextsOverlap('nonEditable', 'composer'), false)
  assert.equal(contextsOverlap('app', 'composer'), true)
  assert.equal(contextsOverlap('app', 'nonEditable'), true)
  assert.equal(KEY_CONTEXT.undo, 'nonEditable')
  assert.equal(KEY_CONTEXT.editQueued, 'composer')

  // Same chord in overlapping contexts collides; in disjoint contexts (composer vs nonEditable) it does not.
  assert.deepEqual(chordCollisions({ ...DEFAULT_CHORDS, undo: DEFAULT_CHORDS.find }), [['find', 'undo']])
  assert.equal(chordOwner(DEFAULT_CHORDS, DEFAULT_CHORDS.undo, 'editQueued'), null)
  assert.deepEqual(chordCollisions({ ...DEFAULT_CHORDS, editQueued: DEFAULT_CHORDS.undo }), [])

  const pt = ptBR as Record<string, string>
  const enMap = en as Record<string, string>
  for (const cmd of KEY_COMMANDS) {
    assert.ok(KEY_GROUPS.includes(KEY_GROUP[cmd]), `group for ${cmd}`)
    assert.ok(pt[`sp.key.${cmd}`]?.trim(), `pt label for ${cmd}`)
    assert.ok(enMap[`sp.key.${cmd}`]?.trim(), `en label for ${cmd}`)
  }
  for (const group of KEY_GROUPS) {
    assert.ok(pt[`sp.keys.group.${group}`]?.trim(), `pt group label for ${group}`)
    assert.ok(enMap[`sp.keys.group.${group}`]?.trim(), `en group label for ${group}`)
  }
})

test('a chord the app or the text boxes already use is never a shortcut, not even one stored before', () => {
  for (const c of ['mod+c', 'mod+v', 'mod+k', 'mod+w']) assert.ok(isFixedChord(c), c)
  assert.deepEqual(Object.values(DEFAULT_CHORDS).filter(isFixedChord), [])
  assert.equal(resolveChords({ newChat: 'mod+c', usage: 'mod+shift+y' }).newChat, DEFAULT_CHORDS.newChat)
  assert.equal(resolveChords({ usage: 'mod+shift+y' }).usage, 'mod+shift+y')
})
