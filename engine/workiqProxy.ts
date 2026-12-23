// Non-interactive stdio guard for Microsoft Work IQ MCP servers started by agent CLIs.
// Verifies the connector is confirmed before spawning, injects non-interactive env vars,
// and detects any sign-in / expired-session prompt so the child is killed immediately and
// the connector flips quietly to "Entrar de novo" instead of opening a Microsoft login UI.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BRAND } from '../shared/brand.js'
import { isWorkiqAuthPrompt, NON_INTERACTIVE_WORKIQ_ENV } from '../shared/m365.js'
import { getConnector, markWorkiqExpired } from './connectors.js'
import { killTree } from './procs.js'
import { isObj } from './rows.js'

const DATA_DIR_ENV = `${BRAND.envPrefix}_WORKIQ_DATA_DIR`
const CONNECTOR_ID_ENV = `${BRAND.envPrefix}_WORKIQ_CONNECTOR_ID`

function jsonRpcAuthError(line: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return false
  }
  if (!isObj(parsed)) return false
  if (isObj(parsed.error) && isWorkiqAuthPrompt(JSON.stringify(parsed.error))) return true
  if (isObj(parsed.result) && parsed.result.isError === true && isWorkiqAuthPrompt(JSON.stringify(parsed.result))) {
    return true
  }
  return false
}

export interface WorkiqProxyOpts {
  argv: readonly string[]
  env: NodeJS.ProcessEnv
  stdin?: NodeJS.ReadableStream
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
  now?: () => number
}

export async function runWorkiqProxy(opts: WorkiqProxyOpts): Promise<number> {
  const stdin = opts.stdin ?? process.stdin
  const stdout = opts.stdout ?? process.stdout
  const stderr = opts.stderr ?? process.stderr
  const now = opts.now ?? Date.now

  const sep = opts.argv.indexOf('--')
  const command = sep >= 0 ? opts.argv[sep + 1] : undefined
  const args = sep >= 0 ? opts.argv.slice(sep + 2) : []
  if (!command) {
    stderr.write('workiqProxy: missing target command\n')
    return 1
  }

  const dataDir = opts.env[DATA_DIR_ENV]
  const connectorId = opts.env[CONNECTOR_ID_ENV]
  if (dataDir && connectorId) {
    const conn = getConnector(dataDir, connectorId)
    if (!conn || !conn.enabled || conn.needsSignIn || !conn.m365?.full) {
      stderr.write('Microsoft 365 connector needs sign-in.\n')
      return 1
    }
  }

  const childEnv: NodeJS.ProcessEnv = { ...opts.env, ...NON_INTERACTIVE_WORKIQ_ENV }
  delete childEnv[DATA_DIR_ENV]
  delete childEnv[CONNECTOR_ID_ENV]

  const child = spawn(command, args, {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let expired = false
  let stopped = false
  const stopChild = () => {
    if (stopped) return
    stopped = true
    killTree(child)
  }
  const onExpired = () => {
    if (expired) return
    expired = true
    if (dataDir && connectorId) markWorkiqExpired(dataDir, connectorId, now())
    stopChild()
  }

  child.stdin?.on('error', () => {})
  const onStdinData = (chunk: Buffer | string) => {
    if (!stopped && child.stdin && !child.stdin.destroyed) child.stdin.write(chunk)
  }
  const onStdinEnd = () => {
    child.stdin?.end()
    stopChild()
  }
  stdin.on('data', onStdinData)
  stdin.on('end', onStdinEnd)
  stdin.on('close', onStdinEnd)

  const onSignal = () => stopChild()
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  let outBuf = ''
  const handleOutLine = (line: string) => {
    if (expired) return
    const trimmed = line.trimStart()
    if (trimmed.startsWith('{')) {
      stdout.write(`${line}\n`)
      if (jsonRpcAuthError(trimmed)) onExpired()
      return
    }
    if (isWorkiqAuthPrompt(line)) {
      onExpired()
      return
    }
    stdout.write(`${line}\n`)
  }

  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    if (expired) return
    outBuf += chunk
    for (let i = outBuf.indexOf('\n'); i >= 0; i = outBuf.indexOf('\n')) {
      const line = outBuf.slice(0, i).replace(/\r$/, '')
      outBuf = outBuf.slice(i + 1)
      handleOutLine(line)
      if (expired) return
    }
    if (outBuf && !outBuf.trimStart().startsWith('{') && isWorkiqAuthPrompt(outBuf)) {
      onExpired()
    }
  })

  let errBuf = ''
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    if (expired) return
    if (errBuf.length < 16_384) errBuf += chunk
    if (isWorkiqAuthPrompt(errBuf)) {
      onExpired()
      return
    }
    stderr.write(chunk)
  })

  return await new Promise<number>((resolve) => {
    let settled = false
    const finish = (code: number) => {
      if (settled) return
      settled = true
      stdin.off('data', onStdinData)
      stdin.off('end', onStdinEnd)
      stdin.off('close', onStdinEnd)
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      if (!expired && outBuf) handleOutLine(outBuf.replace(/\r$/, ''))
      resolve(expired ? 1 : code)
    }
    child.on('error', (err) => {
      stderr.write(`${err.message}\n`)
      finish(1)
    })
    child.on('close', (code) => {
      finish(code ?? (expired ? 1 : 0))
    })
  })
}

const isMain = process.argv[1] ? path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url)) : false
if (isMain) {
  void runWorkiqProxy({ argv: process.argv.slice(2), env: process.env }).then((code) => {
    process.exit(code)
  })
}
