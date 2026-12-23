import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { pairingLines, parseServeArgs } from './cli.js'
import { parseServiceArgs, serveFlags, serviceUnit, unitPath, unitWord } from './service.js'

test('service args: install takes the serve flags (never the environment), uninstall takes none', () => {
  assert.deepEqual(parseServiceArgs(['install']), { action: 'install', print: false, serve: { host: '127.0.0.1', port: 4420, trustProxy: false } })
  assert.deepEqual(parseServiceArgs(['install', '--port', '8080', '--public-url', 'https://ow.exemplo.com/', '--print']),
    { action: 'install', print: true, serve: { host: '127.0.0.1', port: 8080, publicUrl: 'https://ow.exemplo.com', trustProxy: true } })
  assert.deepEqual(parseServiceArgs(['uninstall']), { action: 'uninstall' })
  assert.throws(() => parseServiceArgs(['uninstall', '--purge']), /--purge/)
  assert.throws(() => parseServiceArgs(['start']), /start/)
  assert.throws(() => parseServiceArgs([]), /HELP/)
  assert.throws(() => parseServiceArgs(['install', '--port', 'x']), /Porta|port/)
})

test('serve: the container sets host, port and public URL by environment; flags still win', () => {
  const env = { OPENWIZARD_HOST: '0.0.0.0', OPENWIZARD_PORT: '5000', OPENWIZARD_PUBLIC_URL: 'https://ow.exemplo.com/' }
  assert.deepEqual(parseServeArgs([], env), { host: '0.0.0.0', port: 5000, publicUrl: 'https://ow.exemplo.com', trustProxy: true })
  assert.deepEqual(parseServeArgs(['--host', '127.0.0.1', '--public-url', 'http://10.0.0.2:5000'], env),
    { host: '127.0.0.1', port: 5000, publicUrl: 'http://10.0.0.2:5000', trustProxy: false })
  assert.throws(() => parseServeArgs([], { OPENWIZARD_PUBLIC_URL: 'ftp://x' }), /http/)
})

test('service unit: absolute node and CLI, the serve flags, PATH, restart and boot', () => {
  const serve = parseServeArgs(['--port', '4421', '--public-url', 'https://vps.tail1.ts.net'], {})
  assert.deepEqual(serveFlags(serve), ['serve', '--host', '127.0.0.1', '--port', '4421', '--public-url', 'https://vps.tail1.ts.net'])
  assert.deepEqual(parseServeArgs(serveFlags(serve).slice(1), {}), serve, 'the flags give the same settings back')
  assert.deepEqual(serveFlags({ host: '127.0.0.1', port: 4420, trustProxy: true }).slice(-1), ['--trust-proxy'])
  const unit = serviceUnit({ node: '/home/ana/.local/share/openwizard-server/node/bin/node', cli: '/home/ana/app/dist/engine/cli.js', serve,
    pathEnv: '/home/ana/.local/bin:/usr/bin' })
  const line = (k: string) => unit.split('\n').find((l) => l.startsWith(`${k}=`))
  assert.equal(line('ExecStart'), 'ExecStart="/home/ana/.local/share/openwizard-server/node/bin/node" "/home/ana/app/dist/engine/cli.js" "serve" '
    + '"--host" "127.0.0.1" "--port" "4421" "--public-url" "https://vps.tail1.ts.net"')
  assert.equal(line('Environment'), 'Environment="PATH=/home/ana/.local/bin:/usr/bin"')
  assert.equal(line('Restart'), 'Restart=on-failure')
  assert.equal(line('WantedBy'), 'WantedBy=default.target')
  assert.match(unit, /^\[Unit\][\s\S]*\[Service\][\s\S]*\[Install\]/)
  // systemd expands % and $ and reads \ and " inside quotes: a path with them still means itself.
  assert.equal(unitWord('/opt/a b/100%/$HOME/"x"\\y'), '"/opt/a b/100%%/$$HOME/\\"x\\"\\\\y"')
  assert.equal(unitPath({}, '/home/ana'), path.join('/home/ana', '.config', 'systemd', 'user', 'openwizard.service'))
  assert.equal(unitPath({ XDG_CONFIG_HOME: '/cfg' }, '/home/ana'), path.join('/cfg', 'systemd', 'user', 'openwizard.service'))
  assert.equal(unitPath({ XDG_CONFIG_HOME: 'relativo' }, '/home/ana'), path.join('/home/ana', '.config', 'systemd', 'user', 'openwizard.service'))
})

test('pairing output: the link, the code, where to use them, and the tunnel hint only for a loopback link', () => {
  const at = Date.UTC(2026, 11, 11, 12, 0)
  const local = pairingLines({ url: 'http://127.0.0.1:4420/pair#ABCDEFGH', code: 'ABCD-EFGH', expiresAt: at }, 'owner')
  assert.ok(local.includes('  http://127.0.0.1:4420/pair#ABCDEFGH') && local.some((l) => /^(Código|Code): ABCD-EFGH$/.test(l)))
  assert.ok(local.some((l) => /Adicionar computador|Add computer/.test(l)) && local.some((l) => l.includes('ssh -L 4420:127.0.0.1:4420')))
  const pub = pairingLines({ url: 'https://ow.exemplo.com/pair#ABCDEFGH', code: 'ABCD-EFGH', expiresAt: at }, 'member')
  assert.ok(pub[0]!.includes('member') && !pub.some((l) => l.includes('ssh -L')))
  assert.ok(!pairingLines({ url: 'https://ow.exemplo.com/pair#long', expiresAt: at }, 'owner').some((l) => /^(Código|Code)/.test(l)))
})
