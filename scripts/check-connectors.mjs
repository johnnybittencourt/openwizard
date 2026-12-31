// Maintainer check, needs the network and is not part of the tests: node scripts/check-connectors.mjs [address…]
// Reads what each catalog service publishes about its sign-in. No account, no registration, no token.
import { CONNECTOR_CATALOG } from '../shared/connectorCatalog.ts'

// The addresses come from the service being checked: only https, and never on to where one of them points.
const ask = (url, o) => {
  if (new URL(url).protocol !== 'https:') throw new TypeError('not https')
  return fetch(url, { ...o, redirect: 'manual', signal: AbortSignal.timeout(15_000) })
}
const get = async (url) => {
  try {
    const r = await ask(url, { headers: { accept: 'application/json' } })
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

// Some login pages sit behind a firewall that blocks links naming this computer, after accepting the registration.
// Opened with a made-up app: any answer but 403 passes.
const opens = async (page, host) => {
  try {
    const u = new URL(page)
    const q = { response_type: 'code', client_id: 'example', redirect_uri: `http://${host}:4420/oauth/callback`, code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', state: 'example' }
    for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v)
    const r = await ask(u)
    await r.body?.cancel()
    return r.status !== 403
  } catch {
    return false
  }
}

async function check([id, url]) {
  const u = new URL(url)
  let status, www = ''
  try {
    const r = await ask(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-client', version: '1.0' } } }),
    })
    status = r.status
    www = r.headers.get('www-authenticate') ?? ''
    await r.body?.cancel()
  } catch (e) {
    status = e.name
  }
  const named = /resource_metadata="?([^",\s]+)/.exec(www)?.[1]
  const p = u.pathname.replace(/\/$/, '')
  const res = (named && await get(named)) || await get(`${u.origin}/.well-known/oauth-protected-resource${p}`) || await get(`${u.origin}/.well-known/oauth-protected-resource`)
  const as = new URL(res?.authorization_servers?.[0] ?? u.origin)
  const ap = as.pathname.replace(/\/$/, '')
  const m = await get(`${as.origin}/.well-known/oauth-authorization-server${ap}`) || await get(`${as.origin}/.well-known/openid-configuration${ap}`) || await get(`${as.origin}${ap}/.well-known/openid-configuration`)
  const row = {
    id,
    answers: status,
    signIn: m?.authorization_endpoint && m.token_endpoint ? 'yes' : 'NO',
    registers: m?.registration_endpoint ? 'yes' : 'NO',
    pkce: m?.code_challenge_methods_supported?.includes('S256') ? 'yes' : 'NO',
    clientAuth: m?.token_endpoint_auth_methods_supported?.join(' ') ?? '-',
    renews: !m?.grant_types_supported || m.grant_types_supported.includes('refresh_token') ? 'yes' : 'not listed',
    // 'localhost only' must be in returnAddress (engine/mcpOAuth.ts).
    comesBack: !m?.authorization_endpoint ? '-' : await opens(m.authorization_endpoint, '127.0.0.1') ? 'yes' : await opens(m.authorization_endpoint, 'localhost') ? 'localhost only' : 'NO',
    resource: !res?.resource || res.resource === url ? 'same' : res.resource,
  }
  if (process.env.DETAILS) console.log(JSON.stringify({ id, www, res, m }))
  return row
}

const extra = process.argv.slice(2).map((url) => [new URL(url).hostname, url])
const targets = extra.length ? extra : CONNECTOR_CATALOG.filter((e) => e.connect.kind === 'oauth').map((e) => [e.id, e.connect.url])
const rows = await Promise.all(targets.map(check))
console.table(rows)
const bad = rows.filter((r) => r.signIn === 'NO' || r.registers === 'NO' || r.pkce === 'NO' || r.comesBack === 'NO')
if (bad.length) {
  console.error(`Look at: ${bad.map((r) => r.id).join(', ')}`)
  process.exitCode = 1
}
