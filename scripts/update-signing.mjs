#!/usr/bin/env node
// The owner's half of signed updates (docs/RELEASING.md). The private key never enters the repository nor CI.
//
//   node scripts/update-signing.mjs create-key <private key file, outside the project>
//   node scripts/update-signing.mjs sign --dir <folder with the build files> --key <private key file>
//
// create-key writes the private key there and adds its public half to desktop/update-keys.json, which the app carries.
// sign puts a signature line in each latest*.yml, after checking that every file it lists is the one on disk.
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)
const { dump, load } = require('js-yaml')
const { checkRelease, platformOf, sha512Of, signedBytes } = require('../desktop/update-signature.cjs')

const ROOT = realpathSync.native(join(import.meta.dirname, '..'))
export const KEYS_FILE = join(ROOT, 'desktop', 'update-keys.json')
export const readKeys = (file = KEYS_FILE) => JSON.parse(readFileSync(file, 'utf8'))

/** Refuses a key inside this project, or inside any git checkout (another copy of the project would publish it too). */
function outsideRepo(file) {
  const abs = resolve(file)
  let dir = dirname(abs)
  while (!existsSync(dir)) {
    if (dirname(dir) === dir) throw new Error(`${dir} não está ligado a este computador. Conecte o pendrive e tente de novo.`)
    dir = dirname(dir)
  }
  for (dir = realpathSync.native(dir); ; dir = dirname(dir)) {
    if (dir === ROOT || existsSync(join(dir, '.git'))) throw new Error(`a chave privada não pode ficar dentro do projeto (${dir}). Escolha outra pasta, como um pendrive.`)
    if (dirname(dir) === dir) return abs
  }
}

const publicOf = (privateKey) => createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64')

/** Writes a new private key to `file` (never over an existing one) and its public half into `keysFile`. */
export function createKey(file, keysFile = KEYS_FILE) {
  const abs = outsideRepo(file)
  const { privateKey } = generateKeyPairSync('ed25519')
  mkdirSync(dirname(abs), { recursive: true })
  try {
    writeFileSync(abs, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 })
  } catch (err) {
    throw err.code === 'EEXIST' ? new Error(`${abs} já existe e não foi trocado: perder uma chave em uso impede novas atualizações`) : err
  }
  const publicKey = publicOf(privateKey)
  writeFileSync(keysFile, `${JSON.stringify([...readKeys(keysFile), publicKey], null, 2)}\n`)
  return { file: abs, publicKey }
}

const releaseFiles = (dir) =>
  new Map(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [e.name, join(e.parentPath, e.name)]))

async function checkFiles(feed, name, files) {
  if (!feed?.version || !feed.files?.length) throw new Error(`${name} não lista versão e arquivos`)
  for (const f of feed.files) {
    const at = files.get(f.url)
    if (!at) throw new Error(`${name} aponta para ${f.url}, que não está na pasta`)
    if ((await sha512Of(at)) !== f.sha512) throw new Error(`${f.url} não é o arquivo que ${name} descreve`)
  }
}

const feedsIn = (files) => {
  const feeds = [...files].filter(([n]) => /^latest.*\.yml$/.test(n))
  if (!feeds.length) throw new Error('nenhum latest*.yml na pasta')
  return feeds
}

const firstZip = (feed) => feed.files.find((f) => f.url.endsWith('.zip'))
/** Mac apps up to 1.0.21 take the first zip of the feed, and all of them are Apple Silicon: that build goes first. */
function armFirst(text) {
  const feed = load(text)
  const arm = feed?.files?.find((f) => f.url.endsWith('-arm64.zip'))
  if (!arm || (firstZip(feed) === arm && feed.path === arm.url)) return text
  return dump({ ...feed, files: [arm, ...feed.files.filter((f) => f !== arm)], path: arm.url, sha512: arm.sha512 }, { lineWidth: -1 })
}

// The app needs macOS 13. The updater compares this with os.release(), so it is macOS 13's kernel version: older Macs keep what they have.
const MAC_MINIMUM = '22.0.0'

/** Signs every feed in `dir`. The key must be one the app carries, or every installed app would refuse the release. */
export async function signRelease(dir, keyFile, keys = readKeys()) {
  const privateKey = createPrivateKey(readFileSync(outsideRepo(keyFile)))
  if (!keys.includes(publicOf(privateKey))) throw new Error('esta chave não está em desktop/update-keys.json: os apps instalados recusariam a versão')
  const files = releaseFiles(dir)
  const signed = []
  for (const [name, at] of feedsIn(files)) {
    const raw = readFileSync(at, 'utf8').replace(/^signature:.*\r?\n?/gm, '')
    const text = platformOf(name) === 'darwin' ? `${armFirst(raw.replace(/^minimumSystemVersion:.*\r?\n?/gm, '')).trimEnd()}\nminimumSystemVersion: ${MAC_MINIMUM}\n` : raw
    const feed = load(text)
    await checkFiles(feed, name, files)
    writeFileSync(at, `${text.trimEnd()}\nsignature: ${sign(null, signedBytes(feed, platformOf(name)), privateKey).toString('base64')}\n`)
    signed.push(name)
  }
  await verifyRelease(dir, keys)
  return signed
}

/** Throws unless every feed in `dir` is signed by a key the app carries and lists the files that are there. */
export async function verifyRelease(dir, keys = readKeys()) {
  const files = releaseFiles(dir)
  for (const [name, at] of feedsIn(files)) {
    const feed = load(readFileSync(at, 'utf8'))
    try {
      checkRelease(feed, '0.0.0', keys, platformOf(name))
    } catch (err) {
      throw new Error(`${name}: ${err.reason === 'no_key' ? 'desktop/update-keys.json está vazio' : 'sem assinatura válida'}. Veja docs/RELEASING.md`)
    }
    await checkFiles(feed, name, files)
    if (platformOf(name) === 'darwin' && !firstZip(feed)?.url.endsWith('-arm64.zip')) throw new Error(`${name} precisa listar primeiro o zip arm64: apps antigos pegam o primeiro`)
  }
}

if (process.argv[1] && realpathSync.native(process.argv[1]) === realpathSync.native(import.meta.filename)) {
  const [command, ...rest] = process.argv.slice(2)
  const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined)
  try {
    if (command === 'create-key' && rest[0]) {
      const { file } = createKey(rest[0])
      console.log(`Chave privada criada em ${file}\nGuarde duas cópias (${basename(file)}) e não mostre a ninguém: quem tiver este arquivo publica atualizações no seu nome.\nA parte pública entrou em desktop/update-keys.json: faça o commit desse arquivo.`)
    } else if (command === 'sign' && option('--dir') && option('--key')) {
      const signed = await signRelease(resolve(option('--dir')), option('--key'))
      console.log(`Assinados: ${signed.join(', ')}`)
    } else throw new Error('uso: create-key <arquivo fora do projeto> | sign --dir <pasta> --key <arquivo da chave>')
  } catch (err) {
    console.error(`update-signing: ${err.message}`)
    process.exit(1)
  }
}
