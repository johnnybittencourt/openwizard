import assert from 'node:assert/strict'
import { test } from 'node:test'
import { stepLabel, toolInput, toolTarget, toolTitle } from '../shared/chat/tools.js'
import { previewOf } from '../shared/views.js'

test('toolTitle names MCP tools by server and tool, humanised', () => {
  assert.equal(toolTitle('mcp__claude_ai_Linear__list_issues'), 'Linear · list issues')
  assert.equal(toolTitle('mcp__openwizard__getOpenFile'), 'openwizard · get open file')
  assert.equal(toolTitle('TodoWrite'), 'TodoWrite')
  assert.equal(stepLabel('mcp__openwizard__delegate_task'), 'openwizard · delegate task')
  assert.equal(stepLabel('Bash', 'npm test'), 'Bash: npm test')
})

test('a patch in one text names every file it touches', () => {
  const patchText = '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-x\n+*** Add File: no.ts\n*** Add File: c.ts\n+y\n*** End Patch'
  assert.equal(toolTarget('apply_patch', { patchText }, '/repo'), 'src/a.ts, src/b.ts, c.ts')
  assert.deepEqual(toolInput({ patchText }).files, [], 'what may run without asking never rests on this reading')
})

test('a preview starts at the message, not at the header another chat put on it', () => {
  assert.equal(previewOf('[Do chat "Checkout "beta" fix"]\nReview **cart.js**'), 'Review cart.js')
  assert.equal(previewOf('[Delegado por "Plan"]\nReview it'), 'Review it')
  assert.equal(previewOf('[Do chat] stays'), '[Do chat] stays')
})
