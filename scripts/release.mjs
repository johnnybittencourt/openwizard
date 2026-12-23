#!/usr/bin/env node
// Publishes a final version built by .github/workflows/release.yml: finds that tag's successful run, downloads its
// artifacts (Mac and Windows) with the GitHub CLI, then hands them to scripts/publish-release.mjs, which uploads
// them to the download host (credentials only from ~/openwizard-r2.env). Steps in docs/RELEASING.md.
//
//   node scripts/release.mjs <tag> --key <private key file> [--dry-run] [--next]
//
// --key signs the feeds here, on the owner's machine (scripts/update-signing.mjs); without it nothing is uploaded.
// --dry-run downloads and lists the files and the resulting latest*.yml without uploading anything.
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const keyAt = argv.indexOf('--key')
const key = keyAt >= 0 ? argv.splice(keyAt, 2)[1] : undefined
const tag = argv.find((a) => !a.startsWith('--'))
const passOn = argv.filter((a) => a === '--dry-run' || a === '--next')

const die = (msg) => {
  console.error(`release: ${msg}`)
  process.exit(1)
}
const run = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  if (r.error) die(`${cmd}: ${r.error.message}`)
  if (r.status !== 0) die(`${cmd} ${args.join(' ')} failed`)
  return r.stdout
}

const rules = join(import.meta.dirname, '..', 'dist', 'shared', 'release.js')
if (!existsSync(rules)) die(`${rules} not found: run npm run build first`)
const { isFinalReleaseTag } = await import(pathToFileURL(rules).href)

if (!tag) die('usage: node scripts/release.mjs <tag> --key <private key file> [--dry-run] [--next]')
if (!isFinalReleaseTag(tag)) die(`${tag} is not a final version tag (vX.Y.Z): alpha and beta builds are never published`)
if (!key && !argv.includes('--dry-run')) die('--key is missing: an unsigned release is refused by every installed app (docs/RELEASING.md)')

// The newest run of the release workflow for this tag; it must have finished green.
const runs = JSON.parse(run('gh', ['run', 'list', '--workflow', 'release.yml', '--branch', tag, '--limit', '1', '--json', 'databaseId,status,conclusion,url']))
const latest = runs[0]
if (!latest) die(`no release run for ${tag} yet: push the tag and wait for the workflow`)
if (latest.status !== 'completed') die(`the run for ${tag} is still ${latest.status}: ${latest.url}`)
if (latest.conclusion !== 'success') die(`the run for ${tag} ended ${latest.conclusion}: ${latest.url}`)

const dir = resolve('release', `ci-${tag}`)
rmSync(dir, { recursive: true, force: true }) // only this tag's own download folder
console.log(`downloading run ${latest.databaseId} into ${dir}`)
run('gh', ['run', 'download', String(latest.databaseId), '--dir', dir])

if (key) {
  const signing = spawnSync(process.execPath, [join(import.meta.dirname, 'update-signing.mjs'), 'sign', '--dir', dir, '--key', resolve(key)], { stdio: 'inherit' })
  if (signing.status !== 0) die('not signed, nothing uploaded')
}

const publish = spawnSync(process.execPath, [join(import.meta.dirname, 'publish-release.mjs'), '--dir', dir, ...passOn], { stdio: 'inherit' })
process.exit(publish.status ?? 1)
