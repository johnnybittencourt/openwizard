// A stand-in for the GitHub CLI in tests: never touches the network. Run as `node fake-gh.mjs <gh argv>`.
// OPENWIZARD_FAKE_GH_DIR=<dir>: each call appends {argv, cwd, prompt} to <dir>/argv.jsonl; <dir>/state.json holds
// {auth?: 'ok' | 'no_login', token?: string, tokenFail?: boolean, loginCode?: string, loginDelayMs?: number,
//  loginFail?: boolean, prs?: {[branch]: {number, url, state}}, gql?: {[text in the query]: answer},
//  api?: {[endpoint substring]: string | object}, viewed?: {[repo#n]: {id: string, files: {[path]: 'VIEWED' | 'UNVIEWED' | 'DISMISSED'}}}}
// (missing = logged in, no PRs). `api graphql --input -` logs its stdin to <dir>/stdin.jsonl and answers with `viewed` (when set
// and queried/mutated) or the first gql entry whose key the query contains. `api <endpoint>` answers from `state.api`.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const dir = process.env.OPENWIZARD_FAKE_GH_DIR
if (!dir) {
  process.stderr.write('OPENWIZARD_FAKE_GH_DIR not set\n')
  process.exit(2)
}
const argv = process.argv.slice(2)
fs.appendFileSync(path.join(dir, 'argv.jsonl'), JSON.stringify({ argv, cwd: process.cwd(), prompt: process.env.GH_PROMPT_DISABLED ?? null }) + '\n')
const stateFile = path.join(dir, 'state.json')
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
state.prs ??= {}
const flag = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const done = (code, out = '', err = '') => {
  process.stdout.write(out)
  process.stderr.write(err)
  process.exit(code)
}

const [a, b] = argv
if (a === 'auth' && b === 'status') {
  if (state.auth === 'no_login') done(1, '', 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n')
  done(0, '', 'github.com\n  ✓ Logged in to github.com account someone (keyring)\n')
}
if (a === 'auth' && b === 'token') {
  if (state.auth === 'no_login' || state.tokenFail) done(1, '', 'no oauth token found for github.com\n')
  done(0, `${state.token ?? 'gho_fake_token_123456'}\n`, '')
}
if (a === 'auth' && b === 'login') {
  const code = state.loginCode ?? 'ABCD-1234'
  process.stderr.write(`! First copy your one-time code: ${code}\nPress Enter to open https://github.com/login/device in your browser...\n`)
  const delay = typeof state.loginDelayMs === 'number' ? state.loginDelayMs : 150
  setTimeout(() => {
    if (state.loginFail) done(1, '', 'authentication failed\n')
    state.auth = 'ok'
    fs.writeFileSync(stateFile, JSON.stringify(state))
    done(0, '', '✓ Authentication complete.\n')
  }, delay)
  process.stdin.resume()
} else if (a === 'pr' && b === 'view') {
  // Either `gh pr view --repo ... -- <branch>` or `gh pr view <url> --json title,state`.
  const target = argv.includes('--') ? argv[argv.indexOf('--') + 1] : argv[2]
  const pr = target && state.prs[target]
  if (!pr) done(1, '', `no pull requests found for "${target ?? ''}"\n`)
  done(0, JSON.stringify(pr) + '\n')
} else if (a === 'pr' && b === 'create') {
  const repo = flag('--repo'), head = flag('--head')
  if (!repo || !head || !(argv.includes('--fill') || flag('--title'))) done(1, '', 'must provide --repo, --head and --fill or --title\n')
  const old = state.prs[head]
  if (old) done(1, '', `a pull request for branch "${head}" into branch "main" already exists:\n${old.url}\n`)
  const number = 11 + Object.keys(state.prs).length + 1
  const url = `https://github.com/${repo}/pull/${number}`
  state.prs[head] = { number, url, state: 'OPEN' }
  fs.writeFileSync(stateFile, JSON.stringify(state))
  done(0, `\nCreating pull request for ${head} into main in ${repo}\n\n${url}\n`)
} else if (a === 'pr' && b === 'checkout') {
  // `gh pr checkout <n> --repo <r>`: the pull request's branch (pr-<n>), made from the current one; state.noPr lists numbers that do not exist.
  if ((state.noPr ?? []).includes(Number(argv[2]))) done(1, '', `GraphQL: Could not resolve to a PullRequest with the number of ${argv[2]}.
`)
  const r = spawnSync('git', ['checkout', '-q', '-b', `pr-${argv[2]}`], { encoding: 'utf8' })
  done(r.status ?? 1, '', r.stderr)
} else if (a === 'api' && b === 'graphql') {
  let input = ''
  process.stdin.setEncoding('utf8').on('data', (s) => (input += s)).on('end', () => {
    fs.appendFileSync(path.join(dir, 'stdin.jsonl'), input.replace(/\n/g, ' ') + '\n')
    if (state.viewed && input.includes('viewerViewedState')) {
      const { variables: v = {} } = JSON.parse(input)
      const entry = state.viewed[`${v.owner}/${v.name}#${v.number}`] ?? { id: `PR_${v.number}`, files: {} }
      done(0, JSON.stringify({ data: { repository: { pullRequest: { id: entry.id, files: { pageInfo: { hasNextPage: false, endCursor: null },
        nodes: Object.entries(entry.files).map(([p, s]) => ({ path: p, viewerViewedState: s })) } } } } }))
    }
    if (state.viewed && /(mark|unmark)FileAsViewed/.test(input)) {
      const { query = '', variables: v = {} } = JSON.parse(input)
      const entry = Object.values(state.viewed).find((e) => e.id === v.id)
      const data = {}
      for (const m of query.matchAll(/(m\d+):\s*(mark|unmark)FileAsViewed/g)) {
        const idx = m[1].slice(1)
        if (entry && typeof v[`p${idx}`] === 'string') entry.files[v[`p${idx}`]] = m[2] === 'mark' ? 'VIEWED' : 'UNVIEWED'
        data[m[1]] = { clientMutationId: null }
      }
      fs.writeFileSync(stateFile, JSON.stringify(state))
      done(0, JSON.stringify({ data }))
    }
    const key = Object.keys(state.gql ?? {}).find((k) => input.includes(k))
    if (!key) done(1, '', 'fake gh: no canned answer\n')
    done(0, JSON.stringify(state.gql[key]))
  })
} else if (a === 'api') {
  let ep = ''
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '-H' || argv[i] === '-X' || argv[i] === '--input') i++
    else if (!argv[i].startsWith('-')) { ep = argv[i]; break }
  }
  const key = Object.keys(state.api ?? {}).find((k) => ep === k || ep.includes(k))
  if (!key) done(1, '', 'gh: Not Found (HTTP 404)\n')
  const ans = state.api[key]
  done(0, typeof ans === 'string' ? ans : JSON.stringify(ans))
} else {
  done(2, '', `fake gh: unknown command ${argv.join(' ')}\n`)
}
