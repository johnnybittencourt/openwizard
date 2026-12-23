import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { destinationProblem, noticeBody, noticeLine, shouldNotify, type RoutineNotice } from './routineNotify.js'

const notice: RoutineNotice = {
  routineId: 'routine-daily',
  routine: 'Resumo diário',
  outcome: 'failed',
  finishedAt: '2026-11-11T09:00:00.000Z',
  threadId: 'thread:1',
  runId: 'run:1',
}

describe('routine notify payload', () => {
  it('accepts only public https addresses', () => {
    assert.equal(destinationProblem('webhook', 'https://example.com/hook'), null)
    assert.equal(destinationProblem('slack', 'https://hooks.slack.com/services/T/B/x'), null)
    assert.equal(destinationProblem('teams', 'https://workflows.example.com:443/hook/x'), null)
    for (const url of [
      'not a url',
      'http://example.com/hook',
      'https://user:pass@example.com/hook',
      'https://localhost/hook',
      'https://127.0.0.1/hook',
      'https://0x7f.1/hook',
      'https://[::1]/hook',
      'https://10.0.0.5/hook',
      'https://192.168.1.10:8443/hook',
      'https://169.254.169.254/latest/meta-data',
      'https://[fd00::1]/hook',
      'https://[::ffff:10.0.0.1]/hook',
      'https://printer.local/hook',
      'https://intranet/hook',
    ]) {
      assert.notEqual(destinationProblem('webhook', url), null, url)
      assert.notEqual(destinationProblem('teams', url), null, url)
    }
    assert.notEqual(destinationProblem('slack', 'https://example.com/services/T/B/x'), null)
  })

  it('does not refuse a public name for a label that only sounds internal', () => {
    assert.equal(destinationProblem('webhook', 'https://hooks.internal.acme.com/x'), null)
    assert.equal(destinationProblem('webhook', 'https://hooks.corp.acme.com/x'), null)
    // Numeric addresses are still judged by their range.
    assert.notEqual(destinationProblem('webhook', 'https://192.0.2.1/x'), null)
  })

  it('never repeats the address in its refusal', () => {
    const problem = destinationProblem('webhook', 'http://example.com/secret-token')
    assert.ok(problem !== null && !problem.includes('secret-token'))
  })

  it('sends failures and approval waits always, the rest only with always', () => {
    assert.equal(shouldNotify('failures', 'failed'), true)
    assert.equal(shouldNotify('failures', 'needs_approval'), true)
    assert.equal(shouldNotify('failures', 'test'), true)
    assert.equal(shouldNotify('failures', 'succeeded'), false)
    assert.equal(shouldNotify('failures', 'cancelled'), false)
    assert.equal(shouldNotify('always', 'succeeded'), true)
    assert.equal(shouldNotify('always', 'cancelled'), true)
  })

  it('does not claim that a routine with no recorded conversation never started', () => {
    assert.equal(noticeLine(notice), 'A rotina "Resumo diário" falhou.')
    assert.equal(
      noticeLine({ ...notice, threadId: null }),
      'A rotina "Resumo diário" falhou ao iniciar.',
    )
    assert.equal(
      noticeLine({ ...notice, outcome: 'succeeded' }),
      'A rotina "Resumo diário" terminou.',
    )
    assert.equal(
      noticeLine({ ...notice, outcome: 'cancelled' }),
      'A rotina "Resumo diário" foi parada.',
    )
    assert.equal(
      noticeLine({ ...notice, outcome: 'needs_approval' }),
      'A rotina "Resumo diário" está esperando sua aprovação no OpenWizard.',
    )
    assert.equal(
      noticeLine({ ...notice, outcome: 'test' }),
      'Mensagem de teste do OpenWizard para a rotina "Resumo diário".',
    )
  })

  it('builds the generic webhook JSON, with text only when given', () => {
    assert.deepEqual(noticeBody('webhook', notice), {
      event: 'routine.run',
      routineId: 'routine-daily',
      routine: 'Resumo diário',
      outcome: 'failed',
      finishedAt: '2026-11-11T09:00:00.000Z',
      threadId: 'thread:1',
      runId: 'run:1',
    })
    assert.deepEqual(noticeBody('webhook', { ...notice, text: 'Pronto.' }), {
      event: 'routine.run',
      routineId: 'routine-daily',
      routine: 'Resumo diário',
      outcome: 'failed',
      finishedAt: '2026-11-11T09:00:00.000Z',
      threadId: 'thread:1',
      runId: 'run:1',
      text: 'Pronto.',
    })
  })

  it('keeps Slack mentions and links in the answer inert, and cuts long text', () => {
    const body = noticeBody('slack', {
      ...notice,
      outcome: 'succeeded',
      text: `<!channel> a & b ${'x'.repeat(5_000)}`,
    }) as { text: string }
    assert.ok(body.text.includes('&lt;!channel&gt; a &amp; b'))
    assert.ok(!body.text.includes('<!channel>'))
    assert.ok(body.text.length < 3_200)
  })

  it('wraps the Teams message in an adaptive card', () => {
    const body = noticeBody('teams', { ...notice, text: 'Pronto.' }) as {
      attachments: Array<{ contentType: string; content: { body: Array<{ text: string }> } }>
    }
    assert.equal(body.attachments[0]?.contentType, 'application/vnd.microsoft.card.adaptive')
    assert.deepEqual(
      body.attachments[0]?.content.body.map((block) => block.text),
      ['A rotina "Resumo diário" falhou.', 'Pronto.'],
    )
  })
})
