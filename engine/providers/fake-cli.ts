// Fake CLI for tests: replays a real recorded session so adapters drive it exactly like the real process.
//   OPENWIZARD_FAKE_RECORDING=<file.jsonl> node dist/engine/providers/fake-cli.js [same argv as the real CLI]
//   OPENWIZARD_FAKE_SPEED=1 replays recorded timing (default 0: no waiting).
// Buttons (counted in output frames: stdout lines, or SSE events for http):
//   STALL_AT=n   after n frames, silent and alive      EXIT_AT=n   after n frames, exit 137 abruptly
//   CLOSE_AT=n   after n frames, close stdout (Windows: just silence) / end SSE, stay alive      DUP_AT=n   frame n twice
//   SPAWN_CHILD=1   start a sleeping grandchild, print "fake-cli: child <pid>" on stderr
//   INLOG=<file>    append argv and every stdin line / HTTP request received (the provider-side oracle)
//   FS=<json>       stdio: [{at, write?: {rel: base64}, rm?: [rel]}] applied in the cwd right after output line `at`
//                   (1-based, counted like STALL_AT), so a recorded Write leaves the file a real CLI would (testkit.fakeFs)
// stdio: writes "out"/"err" lines, waits for each "in" line and checks its shape (exit 3 on mismatch).
//   Ids the client chose (jsonrpc id, request_id, clientUserMessageId, --session-id ...) are rewritten to the ones received.
// http: serves the recording (see fake-http.ts) with OPENCODE_SERVER_PASSWORD, prints the recorded banner with the real port.
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { BRAND } from '../../shared/brand.js'
import { frameGate, inlog, knobsFromEnv, serveRecording } from './fake-http.js'
import { parseRecording, UUID } from './recording.js'

const env = (k: string) => process.env[`${BRAND.envPrefix}_FAKE_${k}`]
const knobs = knobsFromEnv(env)
// INLOG "wait" (blocked on stdin), "stall" (silent for good) and "exit" let tests know the fake is quiet without guessing by time.
const die = (code: number, msg: string) => new Promise<never>(() => {
  inlog(knobs, { kind: 'exit' })
  process.stderr.write(`fake-cli: ${msg}\n`, () => process.exit(code))
})
inlog(knobs, { kind: 'spawn', argv: process.argv.slice(2), cwd: process.cwd(), ...(process.env.OPENCODE_DISABLE_PROJECT_CONFIG && { noProjectConfig: true }), ...(process.env.OPENCODE_DISABLE_EXTERNAL_SKILLS && { ownSkills: JSON.parse(process.env.OPENCODE_CONFIG_CONTENT!).skills?.paths }) })
const file = env('RECORDING')
if (!file) await die(2, `${BRAND.envPrefix}_FAKE_RECORDING não definido`)
const rec = parseRecording(readFileSync(file!, 'utf8'))
const speed = Number(env('SPEED')) || 0
const sleep = (ms: number) => (ms * speed > 0 ? new Promise((r) => setTimeout(r, ms * speed)) : Promise.resolve())
const flush = () => Promise.all([process.stdout, process.stderr].map((s) => new Promise((r) => s.write('', r))))
const hang = () => new Promise<never>(() => setInterval(() => {}, 1 << 30))

async function end(code: number | null, signal: string | null) {
  await flush()
  inlog(knobs, { kind: 'exit' })
  if (signal) process.kill(process.pid, signal as NodeJS.Signals)
  process.exit(code ?? 0)
}
const exit137 = () => void flush().then(() => (inlog(knobs, { kind: 'exit' }), process.exit(137)))

if (env('SPAWN_CHILD') === '1') {
  // Windows: outside node's kill-on-exit job, so it outlives us like a real orphan; POSIX: same group, so a group kill reaches it.
  const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore', windowsHide: true, detached: process.platform === 'win32' })
  c.unref()
  process.stderr.write(`fake-cli: child ${c.pid}\n`)
  inlog(knobs, { kind: 'child', child: c.pid })
}

if (rec.header.transport === 'http') {
  const asked = Number(process.argv[process.argv.indexOf('--port') + 1]) || 0 // like the real server: the --port it was given
  const { port } = await serveRecording(rec, { username: process.env.OPENCODE_SERVER_USERNAME, password: process.env.OPENCODE_SERVER_PASSWORD, knobs, onExit: exit137 }, asked)
  for (const e of rec.events)
    if (e.dir === 'out' || e.dir === 'err') (e.dir === 'out' ? process.stdout : process.stderr).write(e.line.replace(/127\.0\.0\.1:\d+/g, `127.0.0.1:${port}`) + '\n')
  process.stdin.on('data', () => {}).on('error', () => {}) // like the real server: stdin is ignored, runs until killed
  inlog(knobs, { kind: 'wait' }) // ponytail: an http fake counts as quiet between requests; its tests wait on SSE frames
} else {
  // recorded id -> id the client actually used
  const strIds = new Map<string, string>()
  const numIds = new Map<number, unknown>()
  const argv = process.argv.slice(2)
  rec.header.args.forEach((a, i) => {
    const flag = rec.header.args[i - 1]
    const j = flag?.startsWith('-') ? argv.indexOf(flag) : -1
    const b = argv[j + 1]
    if (UUID.test(a) && j >= 0 && b && b !== a) strIds.set(a, b)
  })

  const isIdKey = (k: string) => k === 'id' || k === 'uuid' || /(?:Id|_id)$/.test(k)
  const learn = (a: unknown, b: unknown) => {
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return
    for (const [k, v] of Object.entries(a)) {
      const w = (b as Record<string, unknown>)[k]
      if (!isIdKey(k) || v === w || w === undefined) learn(v, w)
      else if (typeof v === 'string') strIds.set(v, String(w))
      else if (typeof v === 'number') numIds.set(v, w)
    }
  }
  const rewrite = (line: string) => {
    let out = line
    for (const [a, b] of strIds) {
      const q = JSON.stringify(b).slice(1, -1)
      out = a.length >= 16 ? out.replaceAll(a, q) : out.replaceAll(`"${a}"`, `"${q}"`)
    }
    if (numIds.size && /"id":\d/.test(out)) {
      try {
        const m = JSON.parse(out) as Record<string, unknown>
        if (typeof m.id === 'number' && numIds.has(m.id) && !('method' in m)) out = JSON.stringify({ ...m, id: numIds.get(m.id) })
      } catch {}
    }
    return out
  }
  const shape = (s: string) => {
    try {
      const o = JSON.parse(s) as Record<string, any>
      return JSON.stringify([o.type, o.method, o.subtype, o.request?.subtype])
    } catch {
      return s
    }
  }

  // The engine may ask the plan's numbers at any moment, and the real CLIs answer beside the turn: never a line of the recording.
  const usageAnswer = (line: string): string | undefined => {
    if (!/get_usage|rateLimits\/read/.test(line)) return
    const m = JSON.parse(line) as Record<string, any>
    if (m.request?.subtype === 'get_usage')
      return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { rate_limits_available: false } } })
    if (m.method === 'account/rateLimits/read') return JSON.stringify({ id: m.id, result: { rateLimits: null } })
  }

  // Every stdin line goes to INLOG as it arrives, even while the replay is stalled.
  const queue: (string | undefined)[] = []
  let wake: (() => void) | undefined
  const take = (v: string | undefined) => (queue.push(v), wake?.())
  createInterface({ input: process.stdin })
    .on('line', (line) => {
      inlog(knobs, { kind: 'in', line })
      const usage = usageAnswer(line)
      if (!usage) return take(line)
      if (gate.state === 'open') process.stdout.write(usage + '\n')
      if (wake) inlog(knobs, { kind: 'wait' }) // still blocked on the recording's next line
    })
    .on('close', () => (inlog(knobs, { kind: 'eof' }), take(undefined)))
  const read = async () => {
    if (!queue.length) inlog(knobs, { kind: 'wait' })
    while (!queue.length) await new Promise<void>((r) => (wake = r))
    wake = undefined
    return queue.shift()
  }
  // process.stdout.destroy() never closes fd 1, so POSIX closes it for real (the parent sees EOF).
  // ponytail: Windows keeps it open (just silence); close the handle there when a test needs EOF.
  const gate = frameGate(knobs, { exit: exit137, close: () => void flush().then(() => process.platform !== 'win32' && closeSync(1)) })
  // ponytail: stdio only; an http fake gets FS when a test needs it there.
  const fsSteps = JSON.parse(env('FS') ?? '[]') as { at: number; write?: Record<string, string>; rm?: string[] }[]
  let outs = 0
  let n = 0
  for (const e of rec.events) {
    if (e.dir === 'out') {
      await sleep(e.dt)
      for (let c = gate.next(); c > 0; c--) process.stdout.write(rewrite(e.line) + '\n')
      if (gate.state !== 'open') (inlog(knobs, { kind: 'stall' }), await hang())
      outs++
      for (const st of fsSteps.filter((x) => x.at === outs)) {
        for (const [rel, b64] of Object.entries(st.write ?? {})) {
          mkdirSync(path.dirname(path.resolve(rel)), { recursive: true })
          writeFileSync(path.resolve(rel), Buffer.from(b64, 'base64'))
        }
        for (const rel of st.rm ?? []) rmSync(path.resolve(rel), { force: true })
      }
      continue
    }
    if (e.dir === 'err') {
      await sleep(e.dt)
      process.stderr.write(rewrite(e.line) + '\n')
      continue
    }
    if (e.dir !== 'in') continue
    n++
    const got = await read()
    if ('eof' in e) {
      if (got !== undefined) await die(3, `entrada ${n}: esperava fechar a entrada e chegou: ${got.slice(0, 200)}`)
      continue // what the CLI printed while shutting down still plays
    }
    // Client closed stdin early: leave like the real CLI.
    if (got === undefined) await end(rec.exit.code ?? 0, null)
    if (shape(got!) !== shape(e.line)) await die(3, `entrada ${n} não corresponde à gravação: esperava ${shape(e.line)}, chegou ${shape(got!)}`)
    try {
      learn(JSON.parse(e.line), JSON.parse(got!))
    } catch {}
  }
  await end(rec.exit.code, rec.exit.signal)
}
