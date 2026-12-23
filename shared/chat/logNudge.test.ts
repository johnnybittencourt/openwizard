import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isLogEntryTool, needsLogNudge, type LogNudgeTool, type LogNudgeTurn } from './logNudge.js'

const turn = (id: string, o: Partial<LogNudgeTurn> = {}): LogNudgeTurn => ({
  id,
  state: 'completed',
  startedAt: 100,
  changedFiles: [],
  cp: null,
  ...o,
})

const tool = (name: string, o: Partial<LogNudgeTool> = {}): LogNudgeTool => ({
  name,
  kind: 'other',
  verb: 'other',
  state: 'ok',
  startedAt: 100,
  ...o,
})

describe('needsLogNudge', () => {
  it('matches log_entry with or without an MCP prefix', () => {
    assert.equal(isLogEntryTool('log_entry'), true)
    assert.equal(isLogEntryTool('mcp__openwizard__log_entry'), true)
    assert.equal(isLogEntryTool('openwizard:LOG_ENTRY'), true)
    assert.equal(isLogEntryTool('read_note'), false)
  })

  it('returns true when the last finished turn changed files and no log_entry ran', () => {
    assert.equal(
      needsLogNudge([
        turn('t1', {
          changedFiles: ['src/app.ts'],
          tools: [tool('Edit', { kind: 'file_change', verb: 'edit', startedAt: 101 })],
        }),
      ]),
      true,
    )
    assert.equal(
      needsLogNudge([
        turn('t1', {
          cp: { state: 'ok', files: 2, added: 5, removed: 1, notTracked: 0 },
        }),
      ]),
      true,
    )
    // An older log_entry does not cover a newer turn that changed files again.
    assert.equal(
      needsLogNudge([
        turn('t1', {
          startedAt: 100,
          tools: [tool('mcp__openwizard__log_entry', { kind: 'mcp', verb: 'mcp', startedAt: 110 })],
        }),
        turn('t2', {
          startedAt: 200,
          changedFiles: ['src/next.ts'],
        }),
      ]),
      true,
    )
  })

  it('returns false when log_entry ran after the changes', () => {
    assert.equal(
      needsLogNudge([
        turn('t1', {
          changedFiles: ['src/app.ts'],
          tools: [
            tool('Edit', { kind: 'file_change', verb: 'edit', startedAt: 101 }),
            tool('mcp__openwizard__log_entry', { kind: 'mcp', verb: 'mcp', startedAt: 105 }),
          ],
        }),
      ]),
      false,
    )
    assert.equal(
      needsLogNudge([
        turn('t1', { startedAt: 100, changedFiles: ['src/app.ts'] }),
        turn('t2', {
          startedAt: 200,
          tools: [tool('log_entry', { kind: 'mcp', verb: 'mcp', startedAt: 205 })],
        }),
      ]),
      false,
    )
  })

  it('returns false when there are no file changes or a turn is still running', () => {
    assert.equal(needsLogNudge([]), false)
    assert.equal(
      needsLogNudge([
        turn('t1', {
          tools: [tool('Read', { kind: 'read', verb: 'read', startedAt: 101 })],
        }),
      ]),
      false,
    )
    assert.equal(
      needsLogNudge([
        turn('t1', { startedAt: 100, changedFiles: ['src/app.ts'] }),
        turn('t2', { startedAt: 200, state: 'running' }),
      ]),
      false,
    )
  })
})
