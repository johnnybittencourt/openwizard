import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { makeApi } from './api.js'
import { readEvents } from './db.js'
import { setAddressCheck } from './notify.js'
import { startServer } from './server.js'
import { accepted, CAPS, refused, run, scripted, until } from './testkit.js'

type StubHit = { method: string; path: string; body: Record<string, unknown> }

async function startStub(t: test.TestContext) {
  const hits: StubHit[] = []
  let status = 200
  let headers: http.OutgoingHttpHeaders = { 'content-type': 'application/json' }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(text) as Record<string, unknown>
      } catch {
        // non-json
      }
      hits.push({ method: req.method ?? '', path: req.url ?? '', body })
      res.writeHead(status, headers)
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return {
    port,
    hits,
    url: (p = '/hook') => `http://127.0.0.1:${port}${p}`,
    setResponse: (code: number, extra: http.OutgoingHttpHeaders = {}) => {
      status = code
      headers = { 'content-type': 'application/json', ...extra }
    },
  }
}

test('bad_notify is refused; saved notify never leaks the URL in views or events', async () => {
  setAddressCheck(null)
  await run({}, async (te) => {
    accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex' }))
    accepted(te.cmd('routine.create', { routineId: 'r1', name: 'Diária', agentId: 'a1', prompt: 'oi', schedule: '0 9 * * *' }))

    for (const bad of [
      'not json',
      '[]',
      JSON.stringify({ target: 'webhook', url: 'http://example.com/hook', on: 'failures' }),
      JSON.stringify({ target: 'webhook', url: 'https://127.0.0.1/hook', on: 'failures' }),
      JSON.stringify({ target: 'webhook', url: 'https://10.0.0.1/hook', on: 'failures' }),
      JSON.stringify({ target: 'slack', url: 'https://example.com/hook', on: 'failures' }),
      JSON.stringify({ target: 'other', url: 'https://example.com/hook', on: 'failures' }),
      JSON.stringify({ target: 'webhook', url: 'https://example.com/hook', on: 'never' }),
      JSON.stringify({ target: 'webhook', on: 'failures' }),
    ]) {
      assert.equal(refused(te.cmd('routine.update', { routineId: 'r1', notify: bad })), 'bad_notify', bad)
    }

    const secretUrl = 'https://hooks.slack.com/services/T000/B000/secret-token-xyz'
    accepted(te.cmd('routine.update', {
      routineId: 'r1',
      notify: JSON.stringify({ target: 'slack', url: secretUrl, on: 'failures' }),
    }))

    const state = te.engine.state()
    const routine = state.routines?.find((r) => r.id === 'r1')
    assert.deepEqual(routine?.notify, { target: 'slack', on: 'failures', host: 'hooks.slack.com' })
    assert.ok(!JSON.stringify(state).includes('secret-token-xyz'), 'state never contains the URL')
    assert.ok(!JSON.stringify(readEvents(te.engine.db)).includes('secret-token-xyz'), 'events never contain the URL')

    // Updating `on` keeps the saved URL without sending it back from the client.
    accepted(te.cmd('routine.update', {
      routineId: 'r1',
      notify: JSON.stringify({ target: 'slack', on: 'always' }),
    }))
    assert.deepEqual(te.engine.state().routines?.find((r) => r.id === 'r1')?.notify, {
      target: 'slack', on: 'always', host: 'hooks.slack.com',
    })

    // Clearing with '' removes the destination.
    accepted(te.cmd('routine.update', { routineId: 'r1', notify: '' }))
    assert.equal(te.engine.state().routines?.find((r) => r.id === 'r1')?.notify, null)
  })
})

test('failure sends once; success with failures does not; success with always includes final answer', async (t) => {
  const stub = await startStub(t)
  setAddressCheck((u) => (u.hostname === '127.0.0.1' ? null : 'blocked'))
  t.after(() => setAddressCheck(null))

  let mode: 'fail' | 'ok' = 'fail'
  const answerText = 'Relatório final pronto.'
  const sc = scripted(CAPS, {
    send(s) {
      setImmediate(() => {
        s.emit({ t: 'ack' })
        if (mode === 'fail') {
          s.emit({ t: 'end', outcome: 'failed', failure: { class: 'refused', message: 'boom', source: 'protocol' } })
        } else {
          s.emit({ t: 'text', delta: answerText })
          s.emit({ t: 'end', outcome: 'completed' })
        }
      })
    },
  })

  await run({ adapters: { codex: sc.adapter } }, async (te) => {
    const secretUrl = stub.url('/hook-secret-123')
    accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex' }))
    accepted(te.cmd('routine.create', { routineId: 'r1', name: 'Resumo', agentId: 'a1', prompt: 'gere resumo', schedule: '0 9 * * *' }))
    accepted(te.cmd('routine.update', {
      routineId: 'r1',
      notify: JSON.stringify({ target: 'webhook', url: secretUrl, on: 'failures' }),
    }))
    assert.ok(!JSON.stringify(te.engine.state()).includes('hook-secret-123'))

    // 1. Failure sends once.
    mode = 'fail'
    accepted(te.cmd('routine.run', { routineId: 'r1', runId: 'run-1' }))
    await te.idle()
    te.tick()
    await te.idle()
    await until(() => stub.hits.length === 1, 'failure notification delivered')
    assert.equal(stub.hits.length, 1)
    assert.equal(stub.hits[0]!.body.event, 'routine.run')
    assert.equal(stub.hits[0]!.body.routineId, 'r1')
    assert.equal(stub.hits[0]!.body.outcome, 'failed')
    assert.equal(stub.hits[0]!.body.runId, 'run-1')
    assert.equal(stub.hits[0]!.body.threadId, 'routine-r1')
    assert.equal(stub.hits[0]!.body.text, undefined)
    // Another tick must not send again.
    te.tick()
    await te.idle()
    assert.equal(stub.hits.length, 1)
    assert.equal(te.engine.state().routines?.[0]?.notifyLast?.ok, true)

    // 2. Success with 'failures' does not send.
    mode = 'ok'
    accepted(te.cmd('routine.run', { routineId: 'r1', runId: 'run-2' }))
    await te.idle()
    te.tick()
    await te.idle()
    assert.equal(te.engine.state().routines?.[0]?.runs?.[0]?.state, 'done')
    assert.equal(stub.hits.length, 1)

    // 3. Success with 'always' sends once with the final agent answer.
    accepted(te.cmd('routine.update', { routineId: 'r1', notify: JSON.stringify({ target: 'webhook', on: 'always' }) }))
    accepted(te.cmd('routine.run', { routineId: 'r1', runId: 'run-3' }))
    await te.idle()
    te.tick()
    await te.idle()
    await until(() => stub.hits.length === 2, 'success notification delivered')
    assert.equal(stub.hits.length, 2)
    assert.equal(stub.hits[1]!.body.outcome, 'succeeded')
    assert.equal(stub.hits[1]!.body.runId, 'run-3')
    assert.equal(stub.hits[1]!.body.text, answerText)
  })
})

test('waiting notifies once on first approval; routine.stop notifies cancelled when on=always', async (t) => {
  const stub = await startStub(t)
  setAddressCheck((u) => (u.hostname === '127.0.0.1' ? null : 'blocked'))
  t.after(() => setAddressCheck(null))

  const sc = scripted(CAPS, {
    send(s) {
      setImmediate(() => {
        s.emit({ t: 'ack' })
        s.emit({ t: 'text', delta: 'Passo 1 feito.' })
        s.emit({ t: 'end', outcome: 'completed' })
      })
    },
  })

  await run({ adapters: { codex: sc.adapter } }, async (te) => {
    accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex' }))
    accepted(te.cmd('routine.create', {
      routineId: 'r1',
      name: 'Fluxo',
      agentId: 'a1',
      schedule: '0 9 * * *',
      steps: [
        { id: 's1', kind: 'agent', prompt: 'fazer' },
        { id: 's2', kind: 'approval', question: 'aprova 1?' },
        { id: 's3', kind: 'approval', question: 'aprova 2?' },
      ],
    }))
    accepted(te.cmd('routine.update', {
      routineId: 'r1',
      notify: JSON.stringify({ target: 'webhook', url: stub.url(), on: 'always' }),
    }))

    accepted(te.cmd('routine.run', { routineId: 'r1', runId: 'run-wait' }))
    await te.idle()
    te.tick()
    await te.idle()
    await until(() => stub.hits.length === 1, 'approval notification delivered')
    assert.equal(stub.hits[0]!.body.outcome, 'needs_approval')
    assert.equal(stub.hits[0]!.body.text, undefined)

    // Approving enters a second waiting step — must not send a second needs_approval notice.
    accepted(te.cmd('routine.decide', { runId: 'run-wait', allow: true }))
    await te.idle()
    assert.equal(te.engine.state().routines?.[0]?.runs?.[0]?.state, 'waiting')
    assert.equal(stub.hits.length, 1)

    // Stopping sends cancelled with the last available agent answer.
    accepted(te.cmd('routine.stop', { runId: 'run-wait' }))
    await te.idle()
    await until(() => stub.hits.length === 2, 'cancelled notification delivered')
    assert.equal(stub.hits[1]!.body.outcome, 'cancelled')
    assert.equal(stub.hits[1]!.body.text, 'Passo 1 feito.')
  })
})

test('POST /api/routines/:id/notify-test sends test notice and does not follow redirects', async (t) => {
  const stub = await startStub(t)
  setAddressCheck((u) => (u.hostname === '127.0.0.1' ? null : 'blocked'))
  t.after(() => setAddressCheck(null))

  await run({}, async (te) => {
    const api = makeApi(te.engine)
    const token = randomBytes(32).toString('base64url')
    const { server, port } = await startServer({ port: 0, api: api.handle, token })
    try {
      const postTest = async (id: string) => {
        const r = await fetch(`http://127.0.0.1:${port}/api/routines/${encodeURIComponent(id)}/notify-test`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: '{}',
        })
        return { status: r.status, body: (await r.json()) as { ok?: boolean; detail?: string; error?: string } }
      }

      assert.equal((await postTest('missing')).status, 404)

      accepted(te.cmd('agent.create', { agentId: 'a1', name: 'Ana', provider: 'codex' }))
      accepted(te.cmd('routine.create', { routineId: 'r1', name: 'Teste', agentId: 'a1', prompt: 'oi', schedule: '0 9 * * *' }))
      accepted(te.cmd('routine.update', {
        routineId: 'r1',
        notify: JSON.stringify({ target: 'webhook', url: stub.url('/secret-path-999'), on: 'failures' }),
      }))

      const ok = await postTest('r1')
      assert.equal(ok.status, 200)
      assert.equal(ok.body.ok, true)
      assert.equal(stub.hits.length, 1)
      assert.equal(stub.hits[0]!.body.outcome, 'test')
      assert.equal(stub.hits[0]!.body.threadId, null)
      assert.equal(stub.hits[0]!.body.runId, null)

      // Redirects are answered as failure, never followed.
      stub.setResponse(302, { location: stub.url('/redirected') })
      const redir = await postTest('r1')
      assert.equal(redir.status, 200)
      assert.equal(redir.body.ok, false)
      assert.ok(redir.body.detail?.includes('302'))
      assert.ok(!redir.body.detail?.includes('secret-path-999'))
      assert.equal(stub.hits.some((h) => h.path === '/redirected'), false)
      assert.equal(te.engine.state().routines?.[0]?.notifyLast?.ok, false)
    } finally {
      api.close()
      server.close()
      server.closeAllConnections()
    }
  })
})
