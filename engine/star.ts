// GitHub repository star detection and direct starring through the `gh` CLI (when installed and logged in).
// Called only on demand when the UI is about to show the star prompt or when the person clicks to star; never at idle.
import { STAR_REPO } from '../shared/starPrompt.js'
import type { Route } from './api.js'
import { execBin, say, type Out } from './git.js'

export type StarStatus = 'starred' | 'unstarred' | 'unknown'
export type StarRunner = (args: string[], timeoutMs: number) => Promise<Out>

const STAR_GH_TIMEOUT_MS = 15_000
const STAR_CHECK_TTL_MS = 10 * 60_000
const STAR_CHECK_FAILURE_TTL_MS = 60_000
const GH_ENV = { GH_PROMPT_DISABLED: '1' }

const HTTP_STARRED = /HTTP\/\S+\s+(?:200|204)\b/
const HTTP_NOT_FOUND = /\bHTTP(?:\/\S+)?\s+404\b/i

export type StarService = {
  check(run: StarRunner, now?: () => number): Promise<StarStatus>
  star(run: StarRunner, now?: () => number): Promise<boolean>
}

export function createStarService(): StarService {
  let inFlight: Promise<StarStatus> | null = null
  let cached: { value: StarStatus; expiresAt: number } | null = null
  let generation = 0

  async function probe(run: StarRunner): Promise<StarStatus> {
    const r = await run(['api', '--include', `user/starred/${STAR_REPO}`], STAR_GH_TIMEOUT_MS)
    const response = `${r.out}\n${r.err}`
    if (r.code === 0) {
      return HTTP_STARRED.test(response) ? 'starred' : 'unknown'
    }
    // Only a confirmed 404 proves the user is authenticated with GitHub and has not starred yet.
    if (HTTP_NOT_FOUND.test(response)) {
      return 'unstarred'
    }
    return 'unknown'
  }

  return {
    check(run: StarRunner, now: () => number = Date.now): Promise<StarStatus> {
      if (cached && cached.expiresAt > now()) {
        return Promise.resolve(cached.value)
      }
      const checkGen = generation
      inFlight ??= probe(run)
        .then((value) => {
          if (generation !== checkGen) {
            return cached?.value ?? value
          }
          const ttl = value === 'unknown' ? STAR_CHECK_FAILURE_TTL_MS : STAR_CHECK_TTL_MS
          cached = { value, expiresAt: now() + ttl }
          return value
        })
        .catch(() => 'unknown' as const)
        .finally(() => {
          inFlight = null
        })
      return inFlight
    },

    async star(run: StarRunner, now: () => number = Date.now): Promise<boolean> {
      try {
        const r = await run(['api', '-X', 'PUT', `user/starred/${STAR_REPO}`], STAR_GH_TIMEOUT_MS)
        if (r.code !== 0) return false
        generation += 1
        cached = { value: 'starred', expiresAt: now() + STAR_CHECK_TTL_MS }
        return true
      } catch {
        return false
      }
    },
  }
}

const service = createStarService()

export const starRoutes: Route[] = [
  {
    method: 'GET',
    path: /^\/api\/github\/star$/,
    async run(c) {
      const bin = c.bins.gh
      if (!bin) return say(200, { status: 'unknown' satisfies StarStatus, canStarDirect: false })
      const run: StarRunner = (args, timeoutMs) =>
        execBin(bin, args, { cwd: c.dirs.data, env: GH_ENV, timeoutMs, maxOut: 16_384 })
      const status = await service.check(run, c.now)
      return say(200, { status, canStarDirect: status !== 'unknown' })
    },
  },
  {
    method: 'POST',
    path: /^\/api\/github\/star$/,
    maxBody: 1024,
    async run(c) {
      const bin = c.bins.gh
      if (!bin) return say(200, { ok: false })
      const run: StarRunner = (args, timeoutMs) =>
        execBin(bin, args, { cwd: c.dirs.data, env: GH_ENV, timeoutMs, maxOut: 16_384 })
      const ok = await service.star(run, c.now)
      return say(200, { ok })
    },
  },
]
