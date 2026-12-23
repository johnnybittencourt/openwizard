import assert from 'node:assert/strict'
import test from 'node:test'
import {
  agentUtf8Bytes,
  appendNotesText,
  clampLineRange,
  clampTerminalLines,
  clampTerminalTimeout,
  eagerTools,
  extraEagerToolNames,
  FILE_READ_MAX_BYTES,
  FILE_READ_MAX_LINES,
  requiresNotesAppendApproval,
  requiresTerminalApproval,
  searchTools,
  sliceLinesCapped,
  stripAnsi,
  tailLinesCapped,
  TERMINAL_READ_MAX_BYTES,
  TERMINAL_READ_MAX_LINES,
  TERMINAL_SEND_DEFAULT_TIMEOUT_MS,
  TERMINAL_SEND_MAX_TIMEOUT_MS,
  type McpToolSpec,
} from './agentTools.js'

test('clampLineRange and sliceLinesCapped honor visible range, requested range, line cap, and UTF-8 byte cap', () => {
  // Uses visibleLines fallback when no explicit range is requested.
  assert.deepEqual(
    clampLineRange({ fallbackRange: [10, 35] }, 100),
    { startLine: 10, endLine: 35, rangeCapped: false },
  )

  // Explicit range overrides fallbackRange and swaps reversed bounds.
  assert.deepEqual(
    clampLineRange({ startLine: 40, endLine: 20, fallbackRange: [1, 10] }, 100),
    { startLine: 20, endLine: 40, rangeCapped: false },
  )

  // Caps span at FILE_READ_MAX_LINES.
  const capped = clampLineRange({ startLine: 1, endLine: 900 }, 1000)
  assert.equal(capped.startLine, 1)
  assert.equal(capped.endLine, FILE_READ_MAX_LINES)
  assert.equal(capped.rangeCapped, true)

  // Slices 1-based lines cleanly.
  const lines = Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join('\n')
  const sliced = sliceLinesCapped(lines, { startLine: 5, endLine: 8 })
  assert.equal(sliced.startLine, 5)
  assert.equal(sliced.endLine, 8)
  assert.equal(sliced.totalLines, 50)
  assert.equal(sliced.truncated, false)
  assert.equal(sliced.text, 'line-5\nline-6\nline-7\nline-8')

  // Enforces byte cap on huge lines without breaking UTF-8.
  const huge = Array.from({ length: 200 }, (_, i) => `${i + 1}: ${'a'.repeat(500)}`).join('\n')
  const byteCapped = sliceLinesCapped(huge, { startLine: 1, endLine: 200 })
  assert.equal(byteCapped.truncated, true)
  assert.ok(agentUtf8Bytes(byteCapped.text) <= FILE_READ_MAX_BYTES)
})

test('tailLinesCapped strips ANSI, enforces N <= 400, and preserves newest output under byte cap', () => {
  assert.equal(stripAnsi('\x1b[31merr\x1b[0m\r\nok'), 'err\nok')
  assert.equal(clampTerminalLines(undefined), 100)
  assert.equal(clampTerminalLines(0), 1)
  assert.equal(clampTerminalLines(999), TERMINAL_READ_MAX_LINES)

  const many = Array.from({ length: 600 }, (_, i) => `\x1b[32mline ${i + 1}\x1b[0m`).join('\n') + '\n'
  const res = tailLinesCapped(many, 999)
  assert.equal(res.totalLines, 600)
  assert.equal(res.lines.length, TERMINAL_READ_MAX_LINES)
  assert.equal(res.lines[0], 'line 201')
  assert.equal(res.lines.at(-1), 'line 600')
  assert.equal(res.truncated, true)

  // Byte cap keeps newest lines from the tail.
  const bigLines = Array.from({ length: 200 }, (_, i) => `L${i + 1}-${'x'.repeat(500)}`).join('\n')
  const bigRes = tailLinesCapped(bigLines, 200)
  assert.equal(bigRes.truncated, true)
  assert.ok(agentUtf8Bytes(bigRes.lines.join('\n')) <= TERMINAL_READ_MAX_BYTES)
  assert.ok(bigRes.lines.at(-1)?.startsWith('L200-'))
})

test('approval policies and timeout clamping follow access level', () => {
  assert.equal(requiresTerminalApproval('ask'), true)
  assert.equal(requiresTerminalApproval('edits'), true)
  assert.equal(requiresTerminalApproval('full'), false)

  assert.equal(requiresNotesAppendApproval('ask'), true)
  assert.equal(requiresNotesAppendApproval('edits'), true)
  assert.equal(requiresNotesAppendApproval('full'), false)

  assert.equal(clampTerminalTimeout(undefined), TERMINAL_SEND_DEFAULT_TIMEOUT_MS)
  assert.equal(clampTerminalTimeout(10), 500)
  assert.equal(clampTerminalTimeout(999_999), TERMINAL_SEND_MAX_TIMEOUT_MS)
})

test('appendNotesText formats empty and non-empty notes with optional heading', () => {
  assert.equal(appendNotesText('', 'First note'), 'First note\n')
  assert.equal(appendNotesText('Existing', 'Next', 'Decisions'), 'Existing\n\n## Decisions\nNext\n')
})

test('deferred tool listing and tool_search return small eager set, category index, exact names, and ranked queries', () => {
  const catalog: McpToolSpec[] = [
    { name: 'tool_search', description: 'Find tools', inputSchema: { type: 'object' }, category: 'core', eager: true },
    { name: 'workspace_state', description: 'See open tabs', inputSchema: { type: 'object' }, category: 'workspace', eager: true },
    { name: 'browser_read', description: 'Read browser tab', inputSchema: { type: 'object' }, category: 'browser', keywords: ['page', 'dom'] },
    { name: 'browser_click', description: 'Click element in browser', inputSchema: { type: 'object' }, category: 'browser', keywords: ['button'] },
    { name: 'notes_append', description: 'Append to conversation notes', inputSchema: { type: 'object' }, category: 'notes', keywords: ['notepad'] },
  ]

  const upFront = eagerTools(catalog)
  assert.deepEqual(upFront.map((t) => t.name), ['tool_search', 'workspace_state'])

  // Empty query returns compact index of deferred tools grouped by category.
  const idx = searchTools(catalog, {})
  assert.equal(idx.mode, 'index')
  if (idx.mode === 'index') {
    assert.equal(idx.eagerCount, 2)
    assert.equal(idx.deferredCount, 3)
    assert.deepEqual(idx.categories.browser?.map((x) => x.name), ['browser_read', 'browser_click'])
    assert.deepEqual(idx.categories.notes?.map((x) => x.name), ['notes_append'])
  }

  // Exact names lookup returns full schemas and reports missing names.
  const byNames = searchTools(catalog, { names: ['notes_append', 'unknown_tool'] })
  assert.equal(byNames.mode, 'names')
  if (byNames.mode === 'names') {
    assert.deepEqual(byNames.matches.map((m) => m.name), ['notes_append'])
    assert.deepEqual(byNames.notFound, ['unknown_tool'])
  }

  // Query search ranks matches and returns full schemas.
  const q = searchTools(catalog, { query: 'browser' })
  assert.equal(q.mode, 'search')
  if (q.mode === 'search') {
    assert.deepEqual(q.matches.map((m) => m.name), ['browser_click', 'browser_read'])
  }
})

test('extraEagerToolNames exposes delegation tools for leaders/delegators and chat tools in projects', () => {
  const team = {
    leaderId: 'a-lead',
    members: [
      { id: 'a-lead', agentId: 'a-lead', model: null, level: null },
      { id: 'a-sub', agentId: 'a-sub', model: null, level: null },
      { id: 'a-leaf', agentId: 'a-leaf', model: null, level: null },
    ],
    edges: [
      { from: 'a-lead', to: 'a-sub' },
      { from: 'a-sub', to: 'a-leaf' },
    ],
  }

  // Leader outside a project gets delegate_task + task_status only.
  assert.deepEqual(
    extraEagerToolNames({ agentId: 'a-lead', projectId: null, personalTeam: team }),
    ['delegate_task', 'task_status'],
  )

  // Non-leader with outgoing "Delega para" edge also gets delegate_task + task_status.
  assert.deepEqual(
    extraEagerToolNames({ agentId: 'a-sub', projectId: null, personalTeam: team }),
    ['delegate_task', 'task_status'],
  )

  // Leaf member outside a project gets no extra eager tools (keeps token cost small).
  assert.deepEqual(
    extraEagerToolNames({ agentId: 'a-leaf', projectId: null, personalTeam: team }),
    [],
  )

  // Agent in a project (e.g. project bot or leaf member) gets read_chat + search_chats, and what almost every task there ends with.
  assert.deepEqual(
    extraEagerToolNames({ agentId: 'a-leaf', projectId: 'p-1', personalTeam: team }),
    ['read_chat', 'search_chats', 'log_entry', 'save_card'],
  )

  // Leader in a project gets both delegation and project chat tools.
  const leaderInProj = extraEagerToolNames({ agentId: 'a-lead', projectId: 'p-1', personalTeam: team })
  assert.deepEqual(leaderInProj, ['delegate_task', 'task_status', 'read_chat', 'search_chats', 'log_entry', 'save_card'])

  // eagerTools includes those extra tools up front alongside core eager tools.
  const catalog: McpToolSpec[] = [
    { name: 'tool_search', description: 'Find tools', inputSchema: { type: 'object' }, category: 'core', eager: true },
    { name: 'delegate_task', description: 'Delegate', inputSchema: { type: 'object' }, category: 'workers' },
    { name: 'task_status', description: 'Status', inputSchema: { type: 'object' }, category: 'workers' },
    { name: 'read_chat', description: 'Read chat', inputSchema: { type: 'object' }, category: 'chats' },
    { name: 'search_chats', description: 'Search chats', inputSchema: { type: 'object' }, category: 'chats' },
    { name: 'notes_read', description: 'Notes', inputSchema: { type: 'object' }, category: 'notes' },
  ]
  const offered = eagerTools(catalog, leaderInProj)
  assert.deepEqual(
    offered.map((t) => t.name),
    ['tool_search', 'delegate_task', 'task_status', 'read_chat', 'search_chats'],
  )
})

test('bot turns: eager chat tool set without open_chat/delegate_task, and no browser tools up front', () => {
  const bot = extraEagerToolNames({ agentId: 'a-luna', projectId: 'p', bot: true })
  for (const n of ['list_chats', 'read_chat', 'search_chats', 'send_to_chat', 'ask_chat', 'task_status', 'post_progress', 'log_entry', 'save_card']) assert.ok(bot.includes(n), n)
  assert.equal(new Set(bot).size, bot.length)
  assert.equal(bot.includes('open_chat'), false)
  assert.equal(bot.includes('delegate_task'), false)
  // A bot that leads a team delegates, but only in its own chat.
  const lead = { agentId: 'a-luna', projectId: 'p', bot: true, projectTeam: { leaderId: 'a-luna', members: [{ agentId: 'a-luna' }, { agentId: 'a-sol' }] } }
  assert.equal(extraEagerToolNames(lead).includes('delegate_task'), true)
  assert.equal(extraEagerToolNames({ ...lead, guest: true }).includes('delegate_task'), false)
  assert.equal(extraEagerToolNames({ ...lead, agentId: 'a-sol' }).includes('delegate_task'), false)
  const catalog: McpToolSpec[] = [
    { name: 'tool_search', description: 'Find tools', inputSchema: { type: 'object' }, category: 'core', eager: true },
    { name: 'browser_click', description: 'Click', inputSchema: { type: 'object' }, category: 'browser', eager: true },
  ]
  assert.deepEqual(eagerTools(catalog, bot, { noBrowser: true }).map((t) => t.name), ['tool_search'])
  assert.deepEqual(eagerTools(catalog, bot).map((t) => t.name), ['tool_search', 'browser_click'])
})
