import assert from 'node:assert/strict'
import test from 'node:test'
import { detectInstall, updatePlan } from './providerUpdates.js'

test('detectInstall classifies npm, self, manager and unknown paths across platforms', () => {
  // npm
  assert.equal(detectInstall('C:\\Users\\ana\\AppData\\Roaming\\npm\\claude.cmd', 'win32'), 'npm')
  assert.equal(detectInstall('C:\\Users\\ana\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', 'win32'), 'npm')
  assert.equal(detectInstall('C:\\Program Files\\nodejs\\codex.cmd', 'win32'), 'npm')
  assert.equal(detectInstall('D:\\tools\\claude.cmd', 'win32', { hasNodeModules: true }), 'npm')
  assert.equal(detectInstall('/usr/local/lib/node_modules/@openai/codex/bin/codex.js', 'darwin'), 'npm')
  assert.equal(detectInstall('/Users/ana/.nvm/versions/node/v22.12.0/bin/gemini', 'darwin'), 'npm')
  assert.equal(detectInstall('/home/ana/.npm-global/bin/opencode', 'linux'), 'npm')
  assert.equal(detectInstall('/Users/ana/.volta/bin/claude', 'darwin'), 'npm')

  // manager (brew, winget, scoop, choco, apt, nix, snap)
  assert.equal(detectInstall('/opt/homebrew/bin/claude', 'darwin'), 'manager')
  assert.equal(detectInstall('/opt/homebrew/Cellar/codex/0.166.0/bin/codex', 'darwin'), 'manager')
  assert.equal(detectInstall('/usr/local/Cellar/opencode/1.19.3/bin/opencode', 'darwin'), 'manager')
  assert.equal(detectInstall('/home/linuxbrew/.linuxbrew/bin/gemini', 'linux'), 'manager')
  assert.equal(detectInstall('C:\\Users\\ana\\scoop\\shims\\claude.exe', 'win32'), 'manager')
  assert.equal(detectInstall('C:\\Users\\ana\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode\\claude.exe', 'win32'), 'manager')
  assert.equal(detectInstall('C:\\ProgramData\\chocolatey\\bin\\codex.exe', 'win32'), 'manager')
  assert.equal(detectInstall('/usr/bin/codex', 'linux'), 'manager')
  assert.equal(detectInstall('/nix/store/abc-claude/bin/claude', 'linux'), 'manager')
  assert.equal(detectInstall('/snap/bin/claude', 'linux'), 'manager')

  // self (per-tool standalone installer paths)
  assert.equal(detectInstall('/Users/ana/.local/bin/claude', 'darwin'), 'self')
  assert.equal(detectInstall('/home/ana/.local/bin/claude', 'linux'), 'self')
  assert.equal(detectInstall('C:\\Users\\ana\\.local\\bin\\claude.exe', 'win32'), 'self')
  assert.equal(detectInstall('/Users/ana/.claude/local/claude', 'darwin'), 'self')
  assert.equal(detectInstall('/home/ana/.opencode/bin/opencode', 'linux'), 'self')
  assert.equal(detectInstall('C:\\Users\\ana\\AppData\\Local\\Kiro-Cli\\kiro-cli.exe', 'win32'), 'self')

  // unknown (editor extensions, fake tour paths, custom dirs, missing)
  assert.equal(detectInstall('C:\\Users\\ana\\.vscode\\extensions\\openai.chatgpt-1.0.0\\bin\\windows-x86_64\\codex.exe', 'win32'), 'unknown')
  assert.equal(detectInstall('/tmp/openwizard-e0-xyz/fake-bin/claude', 'linux'), 'unknown')
  assert.equal(detectInstall('C:\\Users\\ana\\AppData\\Local\\Temp\\openwizard-e0-xyz\\fake-bin\\claude.cmd', 'win32'), 'unknown')
  assert.equal(detectInstall('/opt/custom/bin/claude', 'linux'), 'unknown')
  assert.equal(detectInstall(null, 'linux'), 'unknown')
  assert.equal(detectInstall('', 'win32'), 'unknown')
})

test('updatePlan returns safe npm or self plans per provider and null when unsafe', () => {
  assert.deepEqual(updatePlan('claude', 'npm'), {
    kind: 'npm',
    command: 'npm install -g @anthropic-ai/claude-code@latest',
    argv: ['npm', 'install', '-g', '@anthropic-ai/claude-code@latest'],
  })
  assert.deepEqual(updatePlan('claude', 'self'), {
    kind: 'self',
    command: 'claude update',
    argv: ['claude', 'update'],
  })
  assert.equal(updatePlan('claude', 'manager'), null)
  assert.equal(updatePlan('claude', 'unknown'), null)

  assert.deepEqual(updatePlan('opencode', 'npm'), {
    kind: 'npm',
    command: 'npm install -g opencode-ai@latest',
    argv: ['npm', 'install', '-g', 'opencode-ai@latest'],
  })
  assert.deepEqual(updatePlan('opencode', 'self'), {
    kind: 'self',
    command: 'opencode upgrade',
    argv: ['opencode', 'upgrade'],
  })
  assert.equal(updatePlan('opencode', 'manager'), null)
  assert.equal(updatePlan('opencode', 'unknown'), null)

  assert.deepEqual(updatePlan('codex', 'npm'), {
    kind: 'npm',
    command: 'npm install -g @openai/codex@latest',
    argv: ['npm', 'install', '-g', '@openai/codex@latest'],
  })
  assert.equal(updatePlan('codex', 'self'), null)
  assert.equal(updatePlan('codex', 'manager'), null)
  assert.equal(updatePlan('codex', 'unknown'), null)

  assert.deepEqual(updatePlan('gemini', 'npm'), {
    kind: 'npm',
    command: 'npm install -g @google/gemini-cli@latest',
    argv: ['npm', 'install', '-g', '@google/gemini-cli@latest'],
  })
  assert.equal(updatePlan('gemini', 'self'), null)
  assert.equal(updatePlan('gemini', 'manager'), null)
  assert.equal(updatePlan('gemini', 'unknown'), null)

  for (const id of ['cursor', 'copilot', 'grok', 'kiro', 'antigravity', 'qwen', 'goose', 'auggie', 'droid', 'openai'] as const) {
    assert.equal(updatePlan(id, 'npm'), null)
    assert.equal(updatePlan(id, 'self'), null)
    assert.equal(updatePlan(id, 'manager'), null)
    assert.equal(updatePlan(id, 'unknown'), null)
  }
})
