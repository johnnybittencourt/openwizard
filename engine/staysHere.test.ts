import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test, type TestContext } from 'node:test'
import { onlyReads } from '../shared/chat/risky.js'
import { staysHere } from './staysHere.js'

function setup(t: TestContext) {
  const top = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-stays-')))
  t.after(() => fs.rmSync(top, { recursive: true, force: true }))
  const cwd = path.join(top, 'app')
  const put = (f: string, text = 'x') => { fs.mkdirSync(path.dirname(path.join(top, f)), { recursive: true }); fs.writeFileSync(path.join(top, f), text) }
  const link = (to: string, at: string) => fs.symlinkSync(path.join(top, to), path.join(top, at), 'junction')
  const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', path.join(top, dir), ...args], { stdio: 'pipe' })
  const ok = (command: string, extra = {}) => { const input = { command, ...extra }; return onlyReads({ summary: command, detail: { tool: 'Bash', input } }, cwd) && staysHere(input, cwd) }
  put('app/a.txt')
  return { top, cwd, put, link, git, ok }
}

test('a command that only reads still asks when a link leads out of the folder', (t) => {
  const { top, cwd, put, link, ok } = setup(t)
  for (const f of ['app/src/b.txt', 'app/linked/c.txt', 'app/d1/d2/e.txt', 'out/secret.txt']) put(f)
  link('out', 'app/linked/away')
  link('app/src', 'app/near')
  link('app', 'app/d1/d2/up')
  put('app/hop/x.txt')
  link('app/linked', 'app/hop/on')
  const bash = (p: string) => p.replace(/^([A-Z]):/i, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, '/')
  for (const c of ['cat a.txt src/*.txt', 'cd src && cat b.txt | head -5', 'cd src; cat b.txt', 'cat missing.txt', 'ls -la', 'cat near/b.txt', 'ls */*.txt', 'cat src\\b.txt',
    'grep -n "linked/*/s" src/b.txt', 'grep -R x src', 'Get-ChildItem src | Get-Content', 'grep -rn x .', "grep -n 'foo std.string' src/b.txt", "rg 'foo bar' src", 'grep "a|b" src/b.txt', 'Get-ChildItem src -Recurse -File | Select-String "linked"', `cat "${path.join(cwd, 'a.txt')}"`, `cat "${bash(path.join(cwd, 'a.txt'))}"`]) assert.equal(ok(c), true, c)
  assert.equal(ok('cd d1\\d2; Get-Content e.txt'), process.platform === 'win32', 'a folder only where a backslash separates names')
  for (const c of ['cat linked/away/secret.txt', 'cat linked\\away\\secret.txt', 'cat lin\\ked/away/secret.txt', 'cd linked && cat away/secret.txt', 'cat linked/*/secret.txt', 'cat */away/secret.txt',
    'cat linked/[a]way/secret.txt', 'cd linked/away && cat secret.txt', 'cd nope ; cat linked/away/secret.txt', 'cd src | cat linked/away/secret.txt', 'cat a.txt || cd src ; cat linked/away/secret.txt',
    'cat d1/d2/up/../secret.txt', 'Get-Content a.txt,linked/away/secret.txt', 'grep "x" "linked/away/secret.txt"', 'grep -e x "linked/away/secret.txt"', 'cat "linked/*/secret.txt"', 'grep -R x linked',
    'grep -nR x .', "cat $'linked\\x2faway\\x2fsecret.txt'", `type '"' " & whoami & " '"'`, "type 'a linked/away/secret.txt b'", "rg 'a --pre calc . b'", 'Get-Content Microsoft.PowerShell.Core\\FileSystem::a.txt',
    'cat C:\\Windows\\win.in?,http://x', 'cd d1\\d2 ; cat linked/away/secret.txt', 'grep -R -e x --exclude-dir src', 'grep -R x hop', 'cat **/secret.txt', 'wc --files0-from=a.txt', 'ls -LR', 'Get-ChildItem -Exclude src | Get-Content', 'grep -R x link*', 'rg -L x linked', 'diff -r src linked', 'Get-ChildItem linked -Recurse | Get-Content', 'git diff a.txt linked/away/secret.txt', 'cd linked/away && git status',
    `cat "${path.join(cwd, 'linked', 'away', 'secret.txt')}"`, `cat "${bash(path.join(cwd, 'linked', 'away', 'secret.txt'))}"`]) assert.equal(ok(c), false, c)
  assert.equal(ok('cat secret.txt', { workdir: path.join(cwd, 'linked', 'away') }), false)
  for (let i = 0; i < 2_100; i++) fs.writeFileSync(path.join(top, 'app', 'src', `${i}.txt`), '')
  assert.equal(ok('cat src/*.txt'), false, 'too many to look at one by one')
  assert.equal(ok('cat src/7.txt'), true)
})

test('a Git command that only reads still asks when the repository\'s own settings run a program or it reads elsewhere', (t) => {
  const { cwd, put, git, ok } = setup(t)
  assert.equal(ok('git status'), true, 'no repository: nothing to read')
  assert.equal(ok('git diff a.txt b.txt'), false, 'outside a repository diff compares any two files')
  git('app', 'init', '-q')
  const file = path.join(cwd, '.git', 'config')
  const clean = fs.readFileSync(file, 'utf8')
  const config = (text: string) => fs.writeFileSync(file, clean + text)
  for (const good of ['', '[core]\n\tfsmonitor = true\n\thooksPath = .husky/_\n\tsshCommand = ssh -i key\n[remote "origin"]\n\turl = https://example.com/a.git\n',
    '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n']) {
    config(good)
    for (const c of ['git status', 'ls -la && git log --oneline -5', 'git diff --stat src']) assert.equal(ok(c), true, `${c} ${good}`)
  }
  put('app/hk/post-index-change')
  put('x.inc', '[core]\nfsmonitor = ./x.sh\n')
  for (const bad of ['[core]\n fsmonitor = ./x.sh', '[core] fsmonitor = ./x.sh', '[CORE]\nFSMonitor=./x.sh', '[core]\nfsmonitor = \\\n./x.sh', '[core]\n# note \\\nfsmonitor = ./x.sh', '[core]\ny = a\\\\\nfsmonitor = ./x.sh',
    '[diff "a"]\n\ttextconv = ./x', '[diff]\nexternal = ./x', '[include]\npath = ../../x.inc', '[filter "a"]\nclean = ./x', '[core]\nhooksPath = hk # shared', '[core]\nhooksPath = h"k"', '[core]\nalternateRefsCommand = ./x',
    '[remote "o"]\npromisor = true\n[core]\nsshCommand = ./x', '[remote "o"]\npromisor = true\n[protocol "ext"]\nallow = always', '[gpg]\nprogram = ./x',
    '[extensions]\npartialClone = ./up', '[remote "o"]\npromisor = true\nurl = xx:payload\n[url "hg:"]\ninsteadOf = xx',
    '[remote "UP"]\nurl = https://example.com/x\n[remote "up"]\npromisor = true',
    '[hook "x"]\ncommand = ./x\nevent = post-index-change', '[lfs "extension.x"]\nclean = ./x', '[remote "o"]\npromisor = true\nurl = zed::x\n[alias]\nremote-zed = !./x']) {
    config(bad)
    assert.equal(ok('git status'), false, bad)
    assert.equal(ok('cat a.txt'), true, 'files are still read')
  }
  config('')
  for (const c of ['git diff --no-index a.txt b.txt', 'git diff --no-ind a.txt b.txt', 'git blame --contents a.txt b.txt']) assert.equal(ok(c), false, c)

  // Repositories kept inside the folder: their settings count, and none may name files elsewhere.
  fs.mkdirSync(path.join(cwd, 'sub'))
  git('app/sub', 'init', '-q')
  assert.equal(ok('cd sub && git status'), true)
  git('app/sub', 'config', 'core.fsmonitor', './x.sh')
  put('app/sub/deep/.git', 'junk')
  for (const c of ['cd sub && git status', 'cd sub/deep && git status']) assert.equal(ok(c), false, c)
  git('app/sub', 'config', '--unset', 'core.fsmonitor')
  git('app/sub', 'config', 'core.worktree', '../../../out')
  assert.equal(ok('cd sub && git status'), false, 'its files are outside')
  git('app', 'init', '-q', '--bare', 'bare')
  assert.equal(ok('cd bare && git log'), false)
  assert.equal(ok('git status', { workdir: 'bare' }), false)
  put('app/.gitmodules')
  assert.equal(ok('git status'), false, 'submodules have settings of their own')
})

test('a chat in a folder of a bigger repository, or in a worktree of one, reads it without asking', (t) => {
  const { top, put, git } = setup(t)
  put('repo/pkg/a.txt')
  git('repo', 'init', '-q')
  git('repo', '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'x')
  git('repo', 'worktree', 'add', '-q', '../tree')
  for (const at of ['repo/pkg', 'tree']) assert.equal(staysHere({ command: 'git status' }, path.join(top, at)), true, at)
})

test('a pattern with many stars is answered at once and names the same files', (t) => {
  const { put, link, ok } = setup(t)
  put('out/secret.txt')
  link('out', 'app/Away.d')
  put(`app/${'a'.repeat(60)}c`)
  for (const step of ['a*', '?*']) assert.equal(ok(`ls ${step.repeat(26)}b`), true, 'a matcher that goes back over every star never ends here')
  for (const c of ['a*.d', '*way.d', 'AW?Y.D', '*', '*.*', 'Away.d*', '?way*', '*w*y*d', '**way.d']) assert.equal(ok(`ls ${c}`), false, c)
  link('out', 'app/\u{1F600}') // one ? for bash, two for PowerShell
  for (const c of ['ls ?', 'ls ??']) assert.equal(ok(c), false, c)
  for (const c of ['a*.x', 'way*', '*.dd', 'Awa.d', '?Away.d', 'Awa?.', 'A*?????d', '*.d?', 'Away+*']) assert.equal(ok(`ls ${c}`), true, c)
})
