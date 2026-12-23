import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyToolVisibility, streamedText, unfoldsFor } from '../shared/chat/visibility.js'
import type { Item, Row, TurnRow } from '../shared/chat/rows.js'
import { snoozeChoices } from '../shared/snooze.js'
import { effectiveSettled, effectiveSnoozed } from '../shared/threadState.js'
import type { ToolView } from '../shared/views.js'

const DAY = 86_400_000
const NOW = new Date(2026, 5, 10, 14, 30).getTime() // a Wednesday afternoon, local time
const conv = (o: Partial<Parameters<typeof effectiveSettled>[0]> = {}) => ({ snoozedUntil: null, pendingAttention: 0, pinnedAt: null, queued: 0,
  lastMessageAt: NOW - 10 * DAY, prs: [], ...o })

test('snoozed until a time ahead; a question waiting for the person ends it early', () => {
  assert.equal(effectiveSnoozed(conv({ snoozedUntil: NOW + 1 }), NOW), true)
  assert.equal(effectiveSnoozed(conv({ snoozedUntil: NOW }), NOW), false, 'the wake time itself is awake')
  assert.equal(effectiveSnoozed(conv({ snoozedUntil: NOW + DAY, pendingAttention: 1 }), NOW), false)
  assert.equal(effectiveSnoozed(conv(), NOW), false)
})

test('settled: inactivity days, pull requests that merged or closed, and what never settles', () => {
  const on = { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }
  assert.equal(effectiveSettled(conv(), on, NOW), true)
  assert.equal(effectiveSettled(conv(), { ...on, sidebarAutoSettleAfterDays: 11 }, NOW), false)
  assert.equal(effectiveSettled(conv(), { ...on, sidebarAutoSettleEnabled: false }, NOW), false)
  assert.equal(effectiveSettled(conv({ lastMessageAt: null }), on, NOW), false, 'an empty chat has no activity to age')
  assert.equal(effectiveSettled(conv({ pinnedAt: 1 }), on, NOW), false)
  assert.equal(effectiveSettled(conv({ queued: 1 }), on, NOW), false)
  assert.equal(effectiveSettled(conv({ snoozedUntil: NOW + 1000 }), on, NOW), false)
  const pr = (state: string, updatedAt: number) => ({ url: 'u', number: 1, repo: 'r', title: null, state, updatedAt })
  const fresh = conv({ lastMessageAt: NOW - DAY, prs: [pr('open', NOW)] })
  assert.equal(effectiveSettled(fresh, { ...on, sidebarAutoSettleAfterDays: 1 }, NOW), true)
  assert.equal(effectiveSettled(fresh, { ...on, sidebarAutoSettleAfterDays: 1, sidebarAutoSettleKeepPullRequests: true }, NOW), false)
  const merged = conv({ lastMessageAt: NOW - DAY, prs: [pr('merged', NOW - 1000)] })
  assert.equal(effectiveSettled(merged, {}, NOW), true, 'merge settles by default')
  assert.equal(effectiveSettled(merged, { sidebarAutoSettleOnMerge: false }, NOW), false)
  assert.equal(effectiveSettled(conv({ lastMessageAt: NOW, prs: [pr('merged', NOW - 1000)] }), {}, NOW), false, 'activity after the merge brings it back')
  assert.equal(effectiveSettled(conv({ lastMessageAt: NOW - DAY, prs: [pr('closed', NOW - 1000)] }), { sidebarAutoSettleOnMerge: false }, NOW), true, 'closing always settles')
})

test('imported chats: idle time counts from the import, an explicit settle from production still wins until new activity', () => {
  const on = { sidebarAutoSettleEnabled: true, sidebarAutoSettleAfterDays: 7 }
  const old = conv({ lastMessageAt: NOW - 60 * DAY, importedAt: NOW - DAY })
  assert.equal(effectiveSettled(old, on, NOW), false, 'imported yesterday: not settled on first run')
  assert.equal(effectiveSettled(old, on, NOW + 7 * DAY), true, 'a week after the import it settles like any idle chat')
  assert.equal(effectiveSettled(conv({ lastMessageAt: NOW - 60 * DAY, importedAt: NOW - DAY, settledAt: NOW - DAY }), on, NOW), true, 'settled in production')
  assert.equal(effectiveSettled(conv({ lastMessageAt: NOW, importedAt: NOW - DAY, settledAt: NOW - DAY }), on, NOW), false, 'writing again brings it back')
})

test('snooze choices: durations, today only while ahead, weekday by the real gap, one row per minute', () => {
  const ids = (text: string) => snoozeChoices({ snoozePresets: text }, new Date(NOW)).map((c) => `${c.id}:${c.label}`)
  assert.deepEqual(ids('60m, 3h, 1d'), ['after:60:snooze.in.h', 'after:180:snooze.in.h', 'after:1440:snooze.in.d'])
  assert.deepEqual(ids('today 09:00, today 18:00'), ['at:today:18:00:snooze.evening'])
  assert.deepEqual(ids('tomorrow 09:00, thursday 09:00'), ['at:tomorrow:09:00:snooze.tomorrow'], 'Thursday is tomorrow: one row')
  assert.deepEqual(ids('monday 09:00, friday 08:00'), ['at:friday:08:00:snooze.day', 'at:monday:09:00:snooze.nextWeek'])
  assert.deepEqual(ids('wednesday 15:00'), ['at:wednesday:15:00:snooze.nextDay'])
  assert.deepEqual(ids('nonsense'), ids('60m, 180m, today 18:00, tomorrow 09:00, monday 09:00'), 'an unreadable setting uses the default list')
  const first = snoozeChoices({ snoozePresets: '90m' }, new Date(NOW))[0]!
  assert.deepEqual([first.label, first.n, first.until], ['snooze.in.m', 90, NOW + 90 * 60_000])
})

const tool = (state: ToolView['state']): Item => ({ k: 'tool', key: state, tool: { state } as ToolView })
const text = (key: string): Item => ({ k: 'text', key, text: key })
const turn = (items: Item[], active = false): Row => ({ k: 'turn', key: 't', id: 't', sum: null, m: null, active, items, fold: 'Worked 3s', folded: false,
  header: '3 steps', mark: 'done', loading: false, at: 0, cont: false, files: null, restarted: false, stopped: false, plan: false, partial: false }) satisfies TurnRow
const keys = (r: Row) => (r.k === 'turn' ? r.items.map((i) => i.key) : [])

test('tool visibility: hide successful keeps failures, hide all keeps none, zen keeps the last text of a finished turn', () => {
  const items = [text('a'), tool('ok'), tool('failed'), { k: 'group', key: 'g', tools: [], label: '', failed: 0 } as Item, text('b')]
  const one = (mode: Parameters<typeof applyToolVisibility>[1], row = turn(items)) => applyToolVisibility([row], mode)[0]!
  assert.deepEqual(keys(one('showAll')), ['a', 'ok', 'failed', 'g', 'b'])
  assert.deepEqual(keys(one('hideSuccessful')), ['a', 'failed', 'b'])
  assert.deepEqual(keys(one('hideAll')), ['a', 'b'])
  assert.deepEqual(keys(one('zen')), ['b'])
  assert.deepEqual(keys(one('zen', turn(items, true))), [], 'still answering: the text waits for the end')
  const asking: Item = { k: 'steer', key: 's', m: { id: 'm' } as never }
  assert.deepEqual(keys(one('zen', turn([asking, ...items]))), ['s', 'b'], 'the person’s own words stay')
  assert.equal((one('hideAll') as TurnRow).fold, null)
  assert.equal(unfoldsFor('hideAll') && unfoldsFor('hideSuccessful') && !unfoldsFor('zen') && !unfoldsFor('showAll'), true)
})

test('streamed text: live shows all, paragraph only closed paragraphs (never inside a code block), turn nothing until the end', () => {
  const t = 'One.\n\nTwo is being wri'
  assert.equal(streamedText(t, true, 'live'), t)
  assert.equal(streamedText(t, true, 'paragraph'), 'One.')
  assert.equal(streamedText('Only a start', true, 'paragraph'), '')
  assert.equal(streamedText('Intro\n\n```ts\nlet a\n\nlet b\n\nmore', true, 'paragraph'), 'Intro')
  assert.equal(streamedText(t, true, 'turn'), '')
  for (const mode of ['live', 'paragraph', 'turn'] as const) assert.equal(streamedText(t, false, mode), t, 'a finished reply shows whole')
})
