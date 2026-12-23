#!/usr/bin/env node
// Uploads a whole release (Windows and macOS: installers, zips, blockmaps, then latest.yml and latest-mac.yml) to the
// download bucket behind https://downloads.openwizard.site/, the feed every installed app reads. The feeds go last so no app ever sees a feed pointing at a file that is not there yet.
//
//   node scripts/publish-release.mjs [--dir <folder>] [--dry-run] [--next] [--files-only]
//
// --dir is where the build files are (default release/; subfolders are read too, as `gh run download` makes one per
// platform). Usually run by scripts/release.mjs. Which files go is decided in shared/release.ts (npm run build first).
// Credentials come from ~/openwizard-r2.env (never from the repo):
//   R2_ACCOUNT_ID=...  R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...  R2_BUCKET=...
// --files-only leaves the feeds out: the site can offer the version before installed apps are told to update.
// --next publishes the side-by-side variant under next/ (its own feed, see shared/packaging.ts).
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { verifyRelease } from './update-signing.mjs'

const argv = process.argv.slice(2)
const dryRun = argv.includes('--dry-run')
const filesOnly = argv.includes('--files-only')
const prefix = argv.includes('--next') ? 'next/' : ''
const dirAt = argv.indexOf('--dir')
const releaseDir = resolve(dirAt >= 0 && argv[dirAt + 1] ? argv[dirAt + 1] : 'release')

const die = (msg) => {
  console.error(`publish-release: ${msg}`)
  process.exit(1)
}

const rules = join(import.meta.dirname, '..', 'dist', 'shared', 'release.js')
if (!existsSync(rules)) die(`${rules} not found: run npm run build first`)
const { planRelease } = await import(pathToFileURL(rules).href)

if (!existsSync(releaseDir)) die(`${releaseDir} not found`)
// name -> full path; a name found twice reaches planRelease twice and is refused there.
const found = readdirSync(releaseDir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile())
  .map((e) => ({ name: e.name, path: join(e.parentPath, e.name) }))
const pathOf = new Map(found.map((f) => [f.name, f.path]))
let plan
try {
  plan = planRelease(
    found.map((f) => f.name),
    (name) => readFileSync(pathOf.get(name), 'utf8'),
  )
} catch (err) {
  die(err.message)
}

if (filesOnly) plan.uploads = plan.uploads.filter((n) => !n.endsWith('.yml'))
console.log(`OpenWizard ${plan.version} -> https://downloads.openwizard.site/${prefix}`)
for (const name of plan.uploads) console.log(`  ${prefix}${name}`)
const unsigned = await verifyRelease(releaseDir).then(() => null, (err) => err.message)
console.log(unsigned ? `\nNOT SIGNED: ${unsigned}` : '\nsignatures ok')
if (dryRun) {
  for (const name of plan.uploads.filter((n) => n.endsWith('.yml'))) console.log(`\n--- ${prefix}${name}\n${readFileSync(pathOf.get(name), 'utf8').trimEnd()}`)
  console.log('\ndry run: nothing uploaded')
  process.exit(0)
}

if (unsigned) die('nothing uploaded')

const envPath = join(homedir(), 'openwizard-r2.env')
if (!existsSync(envPath)) die(`${envPath} not found`)
const env = Object.fromEntries(
  readFileSync(envPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(l))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^['"]|['"]$/g, '')]),
)
for (const k of ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET']) if (!env[k]) die(`${k} missing in ${envPath}`)

const host = `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const hmac = (key, data) => createHmac('sha256', key).update(data).digest()

// One S3-style signed PUT (signature version 4, region "auto").
async function put(key, body, contentType, cacheControl) {
  const path = `/${env.R2_BUCKET}/${key.split('/').map(encodeURIComponent).join('/')}`
  const amzDate = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = amzDate.slice(0, 8)
  const hash = sha256(body)
  const headers = {
    'cache-control': cacheControl,
    'content-type': contentType,
    host,
    'x-amz-content-sha256': hash,
    'x-amz-date': amzDate,
  }
  const names = Object.keys(headers).sort()
  const signed = names.join(';')
  const canonical = ['PUT', path, '', ...names.map((n) => `${n}:${headers[n]}`), '', signed, hash].join('\n')
  const scope = `${day}/auto/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  let k = hmac(`AWS4${env.R2_SECRET_ACCESS_KEY}`, day)
  for (const part of ['auto', 's3', 'aws4_request']) k = hmac(k, part)
  const signature = createHmac('sha256', k).update(toSign).digest('hex')
  const { host: _h, ...sent } = headers
  const res = await fetch(`https://${host}${path}`, {
    method: 'PUT',
    headers: { ...sent, authorization: `AWS4-HMAC-SHA256 Credential=${env.R2_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signed}, Signature=${signature}` },
    body,
  })
  if (!res.ok) die(`${key}: HTTP ${res.status} ${await res.text()}`)
}

for (const name of plan.uploads) {
  const isFeed = name.endsWith('.yml')
  // Feeds must never be cached long; installers are immutable per version.
  await put(`${prefix}${name}`, readFileSync(pathOf.get(name)), isFeed ? 'text/yaml' : 'application/octet-stream', isFeed ? 'no-cache' : 'public, max-age=31536000, immutable')
  console.log(`  uploaded ${prefix}${name}`)
}
console.log('done')
