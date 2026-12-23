import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once, untilAnswered, waitsFor } from '../shared/once.js'

test('a second click makes nothing while the first runs or right after a fast answer; a later one works, also after an error', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  let made = 0
  let answer = () => {}
  const slow = once('bot', () => (made++, new Promise<void>((ok) => (answer = ok))))
  t.mock.timers.tick(900)
  await once('bot', async () => made++)
  assert.equal(made, 1, 'still running')
  answer()
  await slow
  t.mock.timers.tick(0)
  await once('bot', async () => made++) // answers at once
  await once('bot', async () => made++) // the second half of a double click
  assert.equal(made, 2)
  await once('team', async () => made++)
  assert.equal(made, 3, 'another action is not held')
  t.mock.timers.tick(500)
  await assert.rejects(once('bot', async () => Promise.reject(new Error('no'))))
  t.mock.timers.tick(500)
  await once('bot', async () => made++)
  assert.equal(made, 4)
})

test('an answer lost on the way is asked for again as the very same request: done once, and the person hears it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const done = new Map<string, string>() // the engine: a command id it knows gets the first receipt
  let cut = 2
  const ask = async () => {
    if (!done.has('c1')) done.set('c1', `bot ${done.size + 1}`)
    if (cut-- > 0) throw new TypeError('Failed to fetch')
    return done.get('c1')!
  }
  const answer = untilAnswered(ask, [300, 1_200])
  for (const ms of [300, 1_200]) await new Promise((r) => setImmediate(r)), t.mock.timers.tick(ms)
  assert.equal(await answer, 'bot 1')
  assert.equal(done.size, 1)
  cut = 9
  const none = untilAnswered(ask, [300])
  await new Promise((r) => setImmediate(r)), t.mock.timers.tick(300)
  assert.equal(await none, null, 'nobody there: unconfirmed')
  let asked = 0
  const choice = untilAnswered(async () => { asked++; throw new TypeError('Failed to fetch') }, waitsFor('agent.update'))
  assert.equal(await choice, null)
  assert.equal(asked, 1, 'a choice never comes back later over a newer one')
  assert.deepEqual(['routine.create', 'message.send', 'delivery.resend', 'routine.update', 'conversation.model', 'turn.stop'].map((t) => waitsFor(t).length > 0),
    [true, true, true, false, false, false])
})
