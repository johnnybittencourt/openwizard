import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isLogEntryTool } from './logNudge.js'

describe('isLogEntryTool', () => {
  it('matches log_entry with or without an MCP prefix', () => {
    assert.equal(isLogEntryTool('log_entry'), true)
    assert.equal(isLogEntryTool('mcp__openwizard__log_entry'), true)
    assert.equal(isLogEntryTool('openwizard:LOG_ENTRY'), true)
    assert.equal(isLogEntryTool('read_note'), false)
  })
})
