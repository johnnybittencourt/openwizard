import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHistoryRecorder, type HistoryTimer, latest } from './browserPrefs.js'

test('the list of local servers is asked again every time; two asks at once are one; a failed one keeps the last list', async () => {
  const answers: (number[] | undefined)[] = [[], [5173], undefined]
  let asked = 0
  const ports = latest(async () => answers[asked++])
  assert.equal(ports.last(), null)
  assert.deepEqual(await Promise.all([ports.ask(), ports.ask()]), [[], []])
  assert.equal(asked, 1)
  assert.deepEqual(await ports.ask(), [5173])
  assert.deepEqual(await ports.ask(), [5173])
  assert.deepEqual([asked, ports.last()], [3, [5173]])
  const failing = latest<number[]>(async () => { throw new Error('offline') })
  assert.equal(await failing.ask(), null)
})

function fakeTimer() {
  let nextId = 1
  const tasks = new Map<number, { fn: () => void; ms: number }>()
  const timer: HistoryTimer = {
    set(fn, ms) {
      const id = nextId++
      tasks.set(id, { fn, ms })
      return id
    },
    clear(id) {
      tasks.delete(id as number)
    },
  }
  const runAll = () => {
    for (const [id, t] of [...tasks]) {
      tasks.delete(id)
      t.fn()
    }
  }
  return { timer, tasks, runAll }
}

test('createHistoryRecorder merges navigate and title into one trailing write', () => {
  const { timer, tasks, runAll } = fakeTimer()
  const writes: { project: string; url: string; title?: string }[] = []
  const rec = createHistoryRecorder((project, url, title) => writes.push({ project, url, title }), timer, 500)

  rec.navigate('p1', 'http://localhost:3000/')
  assert.equal(writes.length, 0)
  assert.equal(tasks.size, 1)

  rec.title('p1', 'http://localhost:3000/', 'My App')
  assert.equal(writes.length, 0)
  assert.equal(tasks.size, 1)

  runAll()
  assert.deepEqual(writes, [{ project: 'p1', url: 'http://localhost:3000/', title: 'My App' }])
})

test('createHistoryRecorder flushes previous URL when navigating to a new URL and skips non-http URLs', () => {
  const { timer, runAll } = fakeTimer()
  const writes: { project: string; url: string; title?: string }[] = []
  const rec = createHistoryRecorder((project, url, title) => writes.push({ project, url, title }), timer, 500)

  rec.navigate('p1', 'about:blank')
  rec.navigate('p1', 'https://example.com/a')
  rec.navigate('p1', 'https://example.com/b')
  assert.deepEqual(writes, [{ project: 'p1', url: 'https://example.com/a', title: undefined }])

  rec.flush()
  assert.deepEqual(writes, [
    { project: 'p1', url: 'https://example.com/a', title: undefined },
    { project: 'p1', url: 'https://example.com/b', title: undefined },
  ])

  rec.navigate('p1', 'https://example.com/c')
  rec.cancel()
  runAll()
  assert.equal(writes.length, 2)
})
