import assert from 'node:assert/strict'
import { test } from 'node:test'
import { rpc, RpcError, type Handlers } from './jsonrpc.js'

function peer(request: Handlers['request'] = () => undefined) {
  const sent: any[] = []
  const notes: [string, unknown][] = []
  const r = rpc((l) => sent.push(JSON.parse(l)), { notify: (m, p) => void notes.push([m, p]), request })
  const feed = async (...ms: (object | string)[]) => {
    for (const m of ms) r.feed(typeof m === 'string' ? m : JSON.stringify(m))
    await r.drained()
  }
  return { r, sent, notes, feed }
}

test('a request resolves with its answer; an error answer rejects with the code', async () => {
  const { r, sent, feed } = peer()
  const a = r.request('a', { x: 1 })
  const b = r.request('b')
  assert.deepEqual(sent, [{ jsonrpc: '2.0', id: 1, method: 'a', params: { x: 1 } }, { jsonrpc: '2.0', id: 2, method: 'b' }])
  await feed({ id: 2, error: { code: -32600, message: 'no rollout' } }, { id: 1, result: { ok: true } })
  assert.deepEqual(await a, { ok: true })
  await assert.rejects(b, (e) => e instanceof RpcError && e.code === -32600 && e.message === 'no rollout')
})

test('notifications in order; noise and answers nobody waits for are dropped', async () => {
  const { r, notes, feed } = peer()
  r.notify('initialized')
  await feed('not json', { method: 'n1', params: { a: 1 } }, { id: 99, result: {} }, { method: 'n2' })
  assert.deepEqual(notes, [['n1', { a: 1 }], ['n2', {}]])
})

test('an answer callback runs before the next line is handled', async () => {
  const order: string[] = []
  const r = rpc(() => {}, { notify: (m) => void order.push(m), request: () => undefined })
  r.request('turn/start').then(() => order.push('ack'))
  r.feed(JSON.stringify({ id: 1, result: {} }))
  r.feed(JSON.stringify({ method: 'delta' }))
  await r.drained()
  assert.deepEqual(order, ['ack', 'delta'])
})

test('every server request is answered: unknown -> -32601, handler result, handler error', async () => {
  const { sent, feed } = peer((m) => (m === 'ok' ? Promise.resolve({ decision: 'accept' }) : m === 'bad' ? Promise.reject(new Error('boom')) : undefined))
  await feed({ id: 'a', method: 'fs/read_text_file' }, { id: 7, method: 'ok' }, { id: 8, method: 'bad' })
  await new Promise((ok) => setImmediate(ok))
  assert.deepEqual(sent, [
    { jsonrpc: '2.0', id: 'a', error: { code: -32601, message: 'method not found: fs/read_text_file' } },
    { jsonrpc: '2.0', id: 7, result: { decision: 'accept' } },
    { jsonrpc: '2.0', id: 8, error: { code: -32603, message: 'boom' } },
  ])
})

test('a deadline or close rejects pending requests without a code', async () => {
  const { r } = peer()
  await assert.rejects(r.request('slow', {}, 5), (e) => e instanceof RpcError && e.code === undefined && /no answer/.test(e.message))
  const p = r.request('x')
  r.close('process exited')
  await assert.rejects(p, (e) => e instanceof RpcError && e.message === 'process exited')
})
