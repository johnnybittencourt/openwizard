// Shared pieces of the recorder: finding a CLI, one recorded process, temp folders, and saving a sanitized,
// leak-checked recording. Each scripts/record/<cli>.mjs exports `scenarios: { name: () => Promise<Result> }`
// where Result = { bin, args, cwd, s, exit, model, notes, transport: 'stdio' | 'http' }.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const outDir = path.join(root, 'engine', 'providers', 'recordings')
/** --dry: print the argv the scenario would spawn and exit, spending nothing. */
export const DRY = process.argv.includes('--dry')
export let R
try {
  R = await import(pathToFileURL(path.join(root, 'dist', 'engine', 'providers', 'recording.js')).href)
} catch {
  console.error('Rode "npm run build" antes de gravar.')
  process.exit(1)
}
export const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version

export const isFile = (f) => {
  try {
    return fs.statSync(f).isFile()
  } catch {
    return false
  }
}
export const json = (s) => {
  try {
    return JSON.parse(s)
  } catch {
    return undefined
  }
}

// --- the production helpers (from dist/): the same CLI lookup, clean environment and tree kill the app uses ---
const P = await import(pathToFileURL(path.join(root, 'dist', 'engine', 'procs.js')).href)
/** PATH, the installer folders and (codex) the editor extension; npm .cmd shims resolve to their target. */
export const which = (name) => P.findCli(name)
export const killTree = (p) => P.killTree(p)
// Nothing from an editor, a parent agent session, npm or our engine leaks in; API keys stay out (subscription login).
export const cleanEnv = P.cleanEnv()
export const need = (bin, name) => {
  if (!bin) {
    console.error(`${name} não encontrado nesta máquina.`)
    process.exit(2)
  }
  return bin
}

// --- one recorded process ---
export function record(bin, args, cwd, env = cleanEnv) {
  if (DRY) {
    console.log(JSON.stringify([bin.command, ...bin.args, ...args]))
    process.exit(0)
  }
  const p = spawn(bin.command, [...bin.args, ...args], { cwd, env, stdio: 'pipe', windowsHide: true })
  p.stdin.on('error', () => {})
  const events = []
  let last = Date.now()
  const push = (e) => {
    const now = Date.now()
    events.push(e.dir === 'req' || e.dir === 'res' ? e : { dir: e.dir, dt: now - last, ...e })
    last = now
  }
  const waiters = []
  const notify = (dir, line) => {
    for (const w of [...waiters])
      if (w.dir === dir && w.pred(line)) {
        waiters.splice(waiters.indexOf(w), 1)
        w.ok(line)
      }
  }
  for (const [dir, s] of [['out', p.stdout], ['err', p.stderr]])
    createInterface({ input: s }).on('line', (line) => {
      push({ dir, line })
      notify(dir, line)
    })
  const exit = new Promise((ok) => p.on('exit', (code, signal) => ok({ kind: 'exit', code, signal })))
  const guard = setTimeout(() => killTree(p), 120_000)
  exit.then(() => clearTimeout(guard))
  const alive = () => p.exitCode === null && p.signalCode === null
  return {
    p, events, push, exit, alive,
    send(obj) {
      const line = JSON.stringify(obj)
      push({ dir: 'in', line })
      p.stdin.write(line + '\n')
    },
    close() {
      if (!alive()) return
      push({ dir: 'in', eof: true })
      p.stdin.end()
    },
    /** Next line (from now) whose parsed JSON matches `pred`. */
    waitFor(pred, ms = 90_000, dir = 'out') {
      return new Promise((ok, fail) => {
        const w = { dir, pred: (l) => pred(json(l) ?? {}, l), ok: (l) => (clearTimeout(t), ok(json(l) ?? l)) }
        const t = setTimeout(() => (waiters.splice(waiters.indexOf(w), 1), fail(new Error(`tempo esgotado esperando a CLI (${ms} ms)`))), ms)
        waiters.push(w)
        exit.then(() => waiters.includes(w) && fail(new Error('a CLI saiu antes do esperado')))
      })
    },
  }
}
export async function finish(s, ms = 10_000) {
  s.close()
  const t = setTimeout(() => killTree(s.p), ms)
  const x = await s.exit
  clearTimeout(t)
  return x
}

const tmpRoot = path.join(os.tmpdir(), 'openwizard-record')
/** Empty temp folder per CLI (keep=true reuses it: some CLIs keep sessions per folder). */
export function freshDir(name, keep = false) {
  const d = path.join(tmpRoot, name)
  if (!keep) fs.rmSync(d, { recursive: true, force: true })
  fs.mkdirSync(d, { recursive: true })
  return fs.realpathSync.native(d)
}

/** Sanitizes, validates and leak-checks; writes engine/providers/recordings/<cli>-<scenario>.jsonl only when clean. */
export async function save(cli, scenario, r) {
  const ctx = { ...R.localCtx(), paths: [[r.cwd, '<cwd>'], [path.join(tmpRoot, cli), '<cwd>']] }
  const clean = (e) =>
    'line' in e ? { ...e, line: R.sanitize(e.line, ctx) } : 'data' in e ? { ...e, data: R.sanitize(e.data, ctx) } : R.sanitize(e, ctx)
  const header = {
    kind: 'header',
    cli,
    cliVersion: (await P.cliVersion(r.bin)) ?? 'unknown',
    model: r.model,
    recordedAt: new Date().toISOString().slice(0, 10),
    transport: r.transport,
    args: R.sanitize(r.args, ctx),
    scenario,
    notes: r.notes,
  }
  // resanitize also drops the rows that tell the setup just by being there (plugin count, a failed hook notice).
  const text = R.resanitize([header, ...r.s.events.map(clean), r.exit].map((o) => JSON.stringify(o)).join('\n') + '\n', ctx)
  R.parseRecording(text)
  // Checked before writing: a leaking file never lands in the committed folder.
  const left = R.leaks(text, ctx)
  if (left.length) {
    console.error(`ATENÇÃO: dados pessoais ainda presentes; nada foi gravado:\n${left.join('\n')}`)
    process.exit(1)
  }
  fs.mkdirSync(outDir, { recursive: true })
  const file = path.join(outDir, `${cli}-${scenario}.jsonl`)
  fs.writeFileSync(file, text)
  console.log(`${path.relative(root, file)}: ${text.split('\n').length - 1} linhas, ${header.cli} ${header.cliVersion}, ${header.model}, saída ${r.exit.code ?? r.exit.signal}`)
}
