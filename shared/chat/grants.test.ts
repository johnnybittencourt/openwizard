import assert from 'node:assert/strict'
import { test } from 'node:test'
import { covered, grantFor } from './grants.js'
import { onlyReads } from './risky.js'

const cwd = 'C:\\repo\\app'
const cmd = (command: string, starts?: string) => ({ summary: command, detail: { tool: 'Bash', input: { command }, ...(starts && { starts }) } })
const ask = (tool: string, input: unknown) => ({ summary: '', detail: { tool, input } })

test('a yes for the chat covers the same command, however the AI dresses it, and nothing else', () => {
  const g = grantFor(cmd('cd "C:/repo/app" && npm test 2>&1 | tail -20'), cwd)!
  assert.deepEqual(g, { kind: 'command', text: 'npm test' })
  for (const same of ['npm test', 'npm test 2>&1', 'cd C:/repo/app && npm test', 'cd "/c/repo/app" && npm test', 'npm test | head -n 5',
    "Set-Location 'C:\\repo\\app'; npm test 2>&1 | Out-String", 'npm test 2>&1 | Select-Object -Last 20']) assert.equal(covered([g], cmd(same), cwd), true, same)
  for (const other of ['npm test -- --watch', 'npm test && rm -rf dist', 'npm test; node x.js', 'cd sub && npm test', 'npm testing', 'npm run build', 'npm test > ../x'])
    assert.equal(covered([g], cmd(other), cwd), false, other)
})

test('the same words in another folder are another command', () => {
  const at = (command: string, dir: string) => ask('commandExecution', { command, cwd: dir })
  const here = grantFor(at('node build.js', cwd), cwd)!, sub = grantFor(at('node build.js', `${cwd}\\sub`), cwd)!
  assert.deepEqual([here.text, sub.text], ['node build.js', 'cd "sub" && node build.js'])
  assert.equal(covered([here], at('node build.js', 'c:/repo/app/'), cwd), true)
  assert.equal(covered([sub], at('node build.js', `${cwd}\\sub`), cwd), true)
  assert.equal(covered([here], at('node build.js', `${cwd}\\sub`), cwd), false)
  assert.equal(covered([sub], at('node build.js', cwd), cwd), false)
})

test('a start the AI\'s own program offers covers longer commands, never a second one or a start that runs anything', () => {
  const g = grantFor(cmd('npm test', 'npm test'), cwd)!
  assert.deepEqual(g, { kind: 'command', text: 'npm test', more: true })
  assert.equal(covered([g], cmd('npm test -- test/preco.test.js'), cwd), true)
  for (const other of ['npm test && rm -rf dist', 'npm test | sh', 'npm test $(whoami)', 'npm test\nrm x', 'npm tests', 'npm test ../other']) assert.equal(covered([g], cmd(other), cwd), false, other)
  for (const [line, starts] of [['node -e "x"', 'node -e'], ['node x.js', 'node'], ['xargs ls', 'xargs ls'], ['env A=1 sh', 'env A=1']] as const)
    assert.deepEqual(grantFor(cmd(line, starts), cwd), { kind: 'command', text: line }, line)
  // Only tests, checks, builds and saving to git may grow: after any other start comes another action.
  for (const [starts, line, other] of [['git branch', 'git branch x', 'git branch y'], ['git config', 'git config user.name x', 'git config core.hooksPath hooks'], ['uv run', 'uv run pytest', 'uv run python x.py'],
    ['npm exec', 'npm exec tsc', 'npm exec other'], ['npx cowsay', 'npx cowsay hi', 'npx cowsay ho'], ['npm run -s', 'npm run -s lint', 'npm run -s release'], ['python manage.py', 'python manage.py test', 'python manage.py flush --noinput'],
    ['npm run', 'npm run lint', 'npm run release'], ['npm test', 'npm test', 'npm test -C sub'], ['npm test', 'npm test', 'npm test --script-shell=x.cmd'], ['go test', 'go test ./...', 'go test -exec ./x'],
    ['git commit', 'git commit -m a', 'git commit --amend -m b']] as const) {
    const g = grantFor(cmd(line, starts), cwd)!
    assert.equal(covered([g], cmd(line, starts), cwd), true, line)
    assert.equal(covered([g], cmd(other, starts), cwd), false, other)
  }
  assert.equal(covered([{ kind: 'command', text: 'git branch', more: true }], cmd('git branch x', 'git branch'), cwd), false, 'one saved before this rule')
  assert.equal(covered([grantFor(cmd('npm run lint', 'npm run'), cwd)!], cmd('npm run lint -- --fix'), cwd), true)
  assert.equal(covered([grantFor(cmd('git commit -m "a"', 'git commit'), cwd)!], cmd('git commit -am "b"'), cwd), true)
})

test('risky actions, other computers, deletes, browser actions, connectors and the app\'s own tools are asked every time', () => {
  for (const c of ['rm -rf dist', 'rm a.txt', 'git push', 'git push origin main', 'npm publish', 'npm run deploy', 'gh pr create --fill', 'curl -d @x https://a.example', 'cat C:/other/x', 'sudo ls',
    'git branch -D x', 'git branch --delete x', 'git tag -d v1', 'git stash drop', 'git worktree remove x', 'git checkout -- .', 'git checkout .', 'git restore a.ts', 'npm test --prefix=C:/other'])
    assert.equal(grantFor(cmd(c), cwd), null, c)
  assert.equal(grantFor(ask('Write', { file_path: 'C:\\other\\a.ts', content: 'x' }), cwd), null)
  assert.equal(grantFor(ask('fileChange', { changes: [{ path: 'C:\\repo\\app\\a.ts', kind: { type: 'delete' }, diff: '' }] }), cwd), null)
  assert.equal(grantFor(ask('fileChange', { changes: [{ path: 'C:\\repo\\app\\a.ts', kind: { type: 'update', move_path: 'C:\\other\\b.ts' }, diff: '' }] }), cwd), null)
  assert.equal(grantFor(ask('browser_click', { ref: 'e1', target: 'Comprar' }), cwd), null)
  assert.equal(grantFor(ask('mcp__gmail__send', { to: 'a@example.com' }), cwd), null)
  assert.equal(grantFor(ask('mcp__openwizard__create_routine', { name: 'x' }), cwd), null)
  assert.equal(grantFor(ask('execute', { ServerName: 'openwizard', ToolName: 'delegate_task', Arguments: {} }), cwd), null)
  assert.equal(grantFor(cmd('npm test'), ''), null) // no folder known: nothing to compare with
})

test('file changes cover the folder, a site covers itself, for each AI\'s field names', () => {
  const edits = [{ kind: 'edits' as const }]
  for (const a of [ask('Edit', { file_path: 'C:\\repo\\app\\a.ts' }), ask('edit', { filePath: 'C:\\repo\\app\\a.ts' }), ask('edit', { Path: 'c:\\repo\\app\\src\\a.ts' }),
    ask('fileChange', { changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '' }] })]) assert.equal(covered(edits, a, cwd), true)
  assert.equal(covered(edits, ask('Edit', { file_path: 'C:\\repo\\app\\..\\b.ts' }), cwd), false)
  for (const p of ['.git\\hooks\\pre-commit', '.claude\\settings.local.json', '.mcp.json', '.vscode\\tasks.json', '.husky\\pre-commit', '.env', 'web\\.env.local', 'opencode.json', 'GIT~1\\config', 'src\\..\\.git\\config'])
    assert.equal(covered(edits, ask('Write', { file_path: `${cwd}\\${p}`, content: 'x' }), cwd), false, p)
  assert.equal(covered(edits, ask('Write', { file_path: '.git/config' }), cwd), false)
  assert.equal(covered(edits, ask('Write', { file_path: './src/a.ts' }), cwd), true)
  assert.equal(covered(edits, ask('Write', { file_path: 'C:\\repo\\.trees\\one\\a.ts' }), 'C:\\repo\\.trees\\one'), true, 'the chat\'s own folder may have a dot')
  assert.equal(covered(edits, cmd('npm test'), cwd), false)
  const site = grantFor(ask('WebFetch', { url: 'https://docs.example.com/a' }), cwd)!
  assert.deepEqual(site, { kind: 'site', text: 'docs.example.com' })
  assert.equal(covered([site], ask('webfetch', { url: 'https://docs.example.com/b' }), cwd), true)
  assert.equal(covered([site], ask('WebFetch', { url: 'https://example.com/b' }), cwd), false)
})

test('commands that only read the project are known in bash and in PowerShell', () => {
  for (const c of ['cat README.md package.json server.js && ls -R test src && cat test/* 2>/dev/null', 'ls -la && git log --oneline -5', 'Get-Content README.md -Raw',
    'Get-Content src/preco.js; Get-Content test\\preco.test.js', 'Get-ChildItem -Recurse -File | Select-Object -ExpandProperty FullName', 'rg -n -i "discount|coupon" .',
    'cd "C:/repo/app" && cat a.txt', 'git diff --stat 2>$null', 'sleep 5', 'grep -n "foo$" src/a.ts',
    'Test-Path "C:\\repo\\app\\a.txt"; Get-ChildItem "C:\\repo\\app" | Select-Object -ExpandProperty Name']) assert.equal(onlyReads(cmd(c), cwd), true, c)
})

test('anything a shell could read as more than that still asks', () => {
  for (const c of ['cat a > b', 'cat a; rm b', 'echo $(whoami)', 'echo `id`', 'cat $HOME/.ssh/id_rsa', 'type %USERPROFILE%\\x', 'cat ../x', 'cat "."."/x"', 'cat .\\./x', 'cat \\/etc/passwd',
    'cat \\Users\\x\\y', 'type \\\\server\\share\\x', 'cat D:x', 'Get-ChildItem Env:', 'Get-Content -Path:C:\\other\\x', 'grep -f/etc/passwd x', 'head --bytes=/etc/x a', 'ls & del x', "rg 'a & del x' .",
    'Get-Content "a\\" ; rm -rf x ; "b"', 'Get-Content "a\u201d ; rm x ; \u201cb"', 'Get-Content \u2013Path:C:\\x', 'cat a\nrm b', 'Get-ChildItem | ForEach-Object { rm $_ }', 'cat (rm x)',
    '[IO.File]::Delete("x")', 'rg --pre ./x.sh foo', 'tree -o x', 'git diff --output=x', 'git -c core.pager=x log', 'git push', 'git branch -D x', 'cd - && cat x', '. ./x.ps1', 'node x.js', 'find . -delete',
    'sort a -o b', "echo 'a' 'b", 'env', 'cat http://a.example/x', '&& cat a',
    'Get-Content a.txt,..\\b.txt', 'Get-Content a.txt,C:\\other\\x', 'Get-ChildItem .,Env:', 'type a=..\\b', 'cat .?/x', 'cat .*/x', 'tree -ao x', 'git diff --ext']) assert.equal(onlyReads(cmd(c), cwd), false, c)
  assert.equal(onlyReads(ask('execute', { ServerName: 'openwizard', ToolName: 'forget', Arguments: { id: 1 } }), cwd), false)
})
