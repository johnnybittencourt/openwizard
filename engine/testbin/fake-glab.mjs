// A stand-in for the GitLab CLI in tests: never touches the network. Run as `node fake-glab.mjs <glab argv>`.
// OPENWIZARD_FAKE_GLAB_DIR=<dir>: each call appends {argv, host, stdin} to <dir>/calls.jsonl; <dir>/state.json holds
// {auth?: 'ok' | 'no_login', hosts?: string[], account?: string, api?: {['METHOD path']: answer}, fail?: {['METHOD path']: stderr}}.
// A key may end with ` ~text`: it then matches only a request whose stdin contains that text (two GraphQL queries on one path).
// `api <path>` answers with the longest `api` key that the request ("GET projects/..?query") starts with; `fail` makes it exit 1.
// A key may end with ` ~text`: it then matches only a request whose stdin contains that text (two GraphQL queries on one path).
// `auth login --stdin` reads the token, signs the host in (state.hosts) and logs the token's length only (never the token).
import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.OPENWIZARD_FAKE_GLAB_DIR
if (!dir) {
  process.stderr.write('OPENWIZARD_FAKE_GLAB_DIR not set\n')
  process.exit(2)
}
const argv = process.argv.slice(2)
const stateFile = path.join(dir, 'state.json')
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
const log = (extra) => fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ argv, host: process.env.GITLAB_HOST ?? null, ...extra }) + '\n')
const flag = (name) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const done = (code, out = '', err = '') => {
  process.stdout.write(out)
  process.stderr.write(err)
  process.exit(code)
}
const readStdin = (then) => {
  let input = ''
  process.stdin.setEncoding('utf8').on('data', (s) => (input += s)).on('end', () => then(input))
}

const [a, b] = argv
if (a === 'auth' && b === 'status') {
  log({})
  const hosts = state.auth === 'no_login' ? [] : (state.hosts ?? ['gitlab.com'])
  if (!hosts.length) done(1, '', 'No GitLab instances have been authenticated with glab. Run glab auth login.\n')
  done(0, '', hosts.map((h) => `${h}\n  ✓ Logged in to ${h} as ${state.account ?? 'ana'} (/home/x/config.yml)\n  ✓ Token found: **************************\n`).join(''))
} else if (a === 'auth' && b === 'login') {
  readStdin((token) => {
    log({ tokenLength: token.trim().length })
    if (token.trim() === 'bad-token-0000') done(1, '', '401 Unauthorized: invalid token\n')
    state.auth = 'ok'
    state.hosts = [...new Set([...(state.hosts ?? []), flag('--hostname')])]
    fs.writeFileSync(stateFile, JSON.stringify(state))
    done(0, '', '✓ Logged in\n')
  })
} else if (a === 'auth' && b === 'logout') {
  log({})
  state.hosts = (state.hosts ?? []).filter((h) => h !== flag('--hostname'))
  fs.writeFileSync(stateFile, JSON.stringify(state))
  done(0, '', '✓ Logged out\n')
} else if (a === 'api') {
  const method = flag('--method') ?? 'GET'
  const request = `${method} ${a === 'api' ? argv[1] : ''}`
  const finish = (input) => {
    log({ request, stdin: input || null })
    const hit = (k) => { const [at, needle] = k.split(' ~'); return request.startsWith(at) && (needle === undefined || input.includes(needle)) }
    const failKey = Object.keys(state.fail ?? {}).sort((x, y) => y.length - x.length).find(hit)
    if (failKey) done(1, '', `${state.fail[failKey]}\n`)
    const key = Object.keys(state.api ?? {}).sort((x, y) => y.length - x.length).find(hit)
    if (!key) done(1, '', `glab: 404 Not Found (HTTP 404) for ${request}\n`)
    done(0, JSON.stringify(state.api[key]))
  }
  if (argv.includes('--input')) readStdin(finish)
  else finish('')
} else if (a === 'mr' && b === 'checkout') {
  log({})
  done(0, '', 'Switched to a new branch\n')
} else {
  log({})
  done(2, '', `fake glab: unknown command ${argv.join(' ')}\n`)
}
