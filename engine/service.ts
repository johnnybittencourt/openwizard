// `openwizard service install|uninstall`: the systemd user service that keeps a Linux server up, also after a reboot.
// The unit text and the argument rules are pure (engine/service.test.ts).
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../shared/brand.js'
import { parseServeArgs, type ServeArgs } from './cli.js'
import { tell } from './say.js'

export const SERVICE_NAME = `${BRAND.cli}.service`

export type ServiceArgs = { action: 'install'; serve: ServeArgs; print: boolean } | { action: 'uninstall' }

/** `install [serve flags] [--print]` or `uninstall`. The environment is not read: the unit says everything it runs with. */
export function parseServiceArgs(args: string[]): ServiceArgs {
  const [action, ...rest] = args
  if (action === 'uninstall') {
    if (rest.length) throw new Error(tell('say.cli.unknown', { arg: rest[0]! }))
    return { action }
  }
  if (action !== 'install') throw new Error(action ? tell('say.cli.badAction', { action }) : 'HELP')
  const print = rest.includes('--print')
  return { action, serve: parseServeArgs(rest.filter((a) => a !== '--print'), {}), print }
}

/** The serve flags that give back the same ServeArgs. */
export function serveFlags(s: ServeArgs): string[] {
  const https = s.publicUrl?.toLowerCase().startsWith('https://') ?? false
  return ['serve', '--host', s.host, '--port', String(s.port), ...(s.publicUrl ? ['--public-url', s.publicUrl] : []),
    ...(s.trustProxy && !https ? ['--trust-proxy'] : [])]
}

/** One systemd word: quoted, with the specifiers (%) and variables ($) it would otherwise expand escaped. */
export const unitWord = (s: string): string => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`

/** The unit file: node runs the CLI's serve; PATH is the installer's, so the engine finds the CLIs the person installed. */
export function serviceUnit(o: { node: string; cli: string; serve: ServeArgs; pathEnv: string }): string {
  return [
    '[Unit]',
    `Description=${BRAND.name} server`,
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    'WorkingDirectory=%h',
    `Environment=${unitWord(`PATH=${o.pathEnv}`)}`,
    `ExecStart=${[o.node, o.cli, ...serveFlags(o.serve)].map(unitWord).join(' ')}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n')
}

export const unitPath = (env: NodeJS.ProcessEnv, home: string): string =>
  path.join(env.XDG_CONFIG_HOME?.startsWith('/') ? env.XDG_CONFIG_HOME : path.join(home, '.config'), 'systemd', 'user', SERVICE_NAME)

const run = (cmd: string, args: string[]): { ok: boolean; out: string } => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}
const systemctl = (...args: string[]) => run('systemctl', ['--user', ...args])

export function runService(args: string[]): void {
  const a = parseServiceArgs(args)
  const file = unitPath(process.env, os.homedir())
  if (a.action === 'install') {
    const unit = serviceUnit({ node: process.execPath, cli: path.join(path.dirname(fileURLToPath(import.meta.url)), 'cli.js'), serve: a.serve,
      pathEnv: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' })
    if (a.print) return void process.stdout.write(unit)
    if (process.platform !== 'linux') throw new Error(tell('say.cli.linuxOnly'))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, unit)
    for (const step of [['daemon-reload'], ['enable', SERVICE_NAME], ['restart', SERVICE_NAME]]) {
      const r = systemctl(...step)
      if (!r.ok) throw new Error(tell('say.cli.stepFailed', { step: `systemctl --user ${step.join(' ')}`, why: r.out }))
    }
    // Without lingering, a user service stops when the person logs out and does not start at boot.
    if (!run('loginctl', ['enable-linger', os.userInfo().username]).ok)
      console.warn(tell('say.cli.linger', { command: `sudo loginctl enable-linger ${os.userInfo().username}` }))
    console.log(tell('say.cli.serviceOn', { name: SERVICE_NAME, file }))
    return
  }
  systemctl('disable', '--now', SERVICE_NAME) // not installed: nothing to stop
  fs.rmSync(file, { force: true })
  systemctl('daemon-reload')
  console.log(tell('say.cli.serviceOff', { name: SERVICE_NAME }))
}
