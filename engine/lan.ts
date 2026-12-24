// Sharing on the same network (Wi-Fi, office, VPN) with no server: this computer runs the relay itself (relay/dev.ts), open only
// while the owner allows it and something is shared, and only to addresses of such networks. What crosses it is encrypted end to
// end by engine/relay.ts, as on any relay.
import os from 'node:os'
import { type DevRelay, startDevRelay } from '../relay/dev.js'
import { isLanIp } from '../shared/relay.js'
import { type Db, tx } from './db.js'
import { one } from './rows.js'

const PORT_KEY = 'lan.port'
// Networks between this computer and its own virtual machines: nobody else is on them.
const VIRTUAL = /vethernet|docker|virtualbox|vmware|vmnet|wsl|^br-|^veth|^virbr|^bridge/i

/** This computer's addresses other people can reach, the usual network first (link-local last: it means no router answered). */
export function lanIps(nets: ReturnType<typeof os.networkInterfaces> = os.networkInterfaces()): string[] {
  const ips = Object.entries(nets).filter(([name]) => !VIRTUAL.test(name)).flatMap(([, list]) => list ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal && isLanIp(a.address)).map((a) => a.address)
  const last = (ip: string) => Number(ip.startsWith('169.254.'))
  return [...new Set(ips)].sort((a, b) => last(a) - last(b)).slice(0, 6)
}

export type Lan = {
  /** Opens or closes to match what the owner allows and shares; resolves once it does. */
  sync(): Promise<void>
  /** The relay as this engine reaches it; '' while closed. */
  url(): string
  /** The same relay as other computers reach it. */
  addresses(): string[]
  close(): Promise<void>
}

export function createLan(o: { db: Db; room(): string; want(): boolean }): Lan {
  let hub: DevRelay | null = null
  let closed = false
  let work: Promise<void> = Promise.resolve()
  const port = () => Number(new URL(hub!.url).port)

  async function open(): Promise<void> {
    const lan = { room: o.room(), from: isLanIp }
    const saved = Number(one<{ value: string }>(o.db, 'SELECT value FROM kv WHERE key = ?', PORT_KEY)?.value ?? 0)
    // The same port every time: people who joined keep this address.
    hub = (saved ? await startDevRelay({ port: saved, lan }).catch(() => null) : null) ?? (await startDevRelay({ lan }))
    if (port() !== saved) tx(o.db, () => o.db.prepare('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(PORT_KEY, String(port())))
  }
  const step = async () => {
    const want = !closed && o.want()
    if (want && !hub) await open()
    else if (!want && hub) {
      const h = hub
      hub = null
      await h.close()
    }
  }
  const sync = () => (work = work.then(step).catch(() => { /* no network or port: stays closed, the page says so */ }))
  return {
    sync,
    url: () => hub?.url ?? '',
    addresses: () => (hub ? lanIps().map((ip) => `ws://${ip}:${port()}`) : []),
    close() {
      closed = true
      return sync()
    },
  }
}
