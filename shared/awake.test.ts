import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { isAwakeMode, wantsAwake, type AwakeState } from './awake.js'

const { keepAwake } = createRequire(import.meta.url)(path.join(import.meta.dirname, '..', '..', 'desktop', 'awake.cjs'))

test('wantsAwake follows the mode, work and quitting', () => {
  assert.equal(wantsAwake('always', false, false), true)
  assert.equal(wantsAwake('work', true, false), true)
  assert.equal(wantsAwake('work', false, false), false)
  assert.equal(wantsAwake('off', true, false), false)
  assert.equal(wantsAwake('always', true, true), false, 'never held while quitting')
  assert.equal(isAwakeMode('always'), true)
  assert.equal(isAwakeMode('sempre'), false)
})

function setup(t: test.TestContext, platform = 'win32') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awake-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const held = new Map<number, string>(), said: AwakeState[] = [], power = new EventEmitter()
  const system = { refuses: false, starts: 0 }
  const blocker = {
    start: (kind: string) => {
      const id = system.starts++ // Electron's first id is 0
      if (!system.refuses) held.set(id, kind)
      return id
    },
    stop: (id: number) => held.delete(id),
    isStarted: (id: number) => held.has(id),
  }
  const awake = keepAwake({ blocker, file: path.join(dir, 'awake.json'), tell: (s: AwakeState) => said.push(s), platform })
  return { awake, power, said, system, held: () => [...held.values()], lose: () => held.clear() }
}

test('the hold follows the mode and the work, one at a time, and goes when the app quits', (t) => {
  const { awake, power, said, held } = setup(t)
  awake.busy(true)
  assert.deepEqual(held(), [], 'nothing before the app is ready')
  awake.start(power)
  assert.deepEqual(held(), ['prevent-display-sleep'])
  assert.deepEqual(said.at(-1), { mode: 'work', wanted: true, active: true, screen: true })
  awake.busy(true)
  awake.set('always')
  awake.busy(false)
  assert.deepEqual(held(), ['prevent-display-sleep'])
  awake.set('work')
  assert.deepEqual(held(), [], 'the work ended')
  assert.deepEqual(said.at(-1), { mode: 'work', wanted: false, active: false, screen: true })
  awake.set('always')
  awake.set('off')
  assert.deepEqual(held(), [])
  awake.set('always')
  awake.quit()
  assert.deepEqual(held(), [])
})

test('asked again after a sleep or an unlock; a refusal is told and choosing the mode retries', (t) => {
  const { awake, power, said, system, held, lose } = setup(t)
  awake.set('always')
  awake.start(power)
  for (const e of ['resume', 'unlock-screen']) {
    lose()
    assert.equal(awake.state().active, false, 'never says held when it is not')
    power.emit(e)
    assert.deepEqual(held(), ['prevent-display-sleep'])
  }
  const starts = system.starts
  power.emit('resume')
  assert.equal(system.starts, starts + 1, 'renewed even when it looks held')
  assert.equal(held().length, 1)
  system.refuses = true
  power.emit('resume')
  assert.deepEqual(said.at(-1), { mode: 'always', wanted: true, active: false, screen: true })
  system.refuses = false
  awake.set('always')
  assert.equal(said.at(-1)!.active, true)
})

test('other systems keep the computer awake and let the screen turn off', (t) => {
  const { awake, power, held } = setup(t, 'darwin')
  awake.set('always')
  awake.start(power)
  assert.deepEqual(held(), ['prevent-app-suspension'])
  assert.equal(awake.state().screen, false)
})
