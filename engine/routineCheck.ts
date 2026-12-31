// The free look before a scheduled run: the person's own command in the project's folder says whether the AI is worth starting.
// Only the person sets it ('routine.check'); "run now" and webhooks are asked for by someone, so they go without it.
import fs from 'node:fs'
import type { RoutineCheckResult } from '../shared/views.js'
import type { Actions } from './actions.js'
import type { Command, Failure, Routine } from './model.js'
import { getConv, one } from './rows.js'
import { checkEnded, command, routineBusy, routineCheck, type StoreCtx } from './store.js'

const LIMIT_MS = 60_000
const TEXT = 2_000 // chars of what it printed kept with a refusal

export function createChecks(d: { ctx: StoreCtx; actions: Pick<Actions, 'runCommand'>; attempt(fn: () => unknown): void
  folder(conversationId: string): undefined | Promise<undefined | 'back' | Failure> }) {
  const { ctx } = d
  const going = new Map<string, Promise<void>>()

  async function run(r: Routine, line: string, key: string): Promise<RoutineCheckResult | null> {
    await d.folder(r.conversation_id) // the routine's own copy of the project, when the app had taken it away
    const cwd = getConv(ctx.db, r.conversation_id)?.cwd
    if (!cwd || !fs.existsSync(cwd)) return { state: 'failed', why: 'folder', text: '' }
    const out = await d.actions.runCommand(key, cwd, line, { timeoutMs: LIMIT_MS })
    if ('error' in out) return out.error === 'closing' ? null : { state: 'failed', why: 'start', text: '' }
    const text = out.output.trim()
    if (out.timedOut) return { state: 'failed', why: 'timeout', text }
    if (out.state === 'stopped') return null // the app is closing: the same run is due again at the next start
    // 1 is also how a shell or a script says that it broke, and then it writes an error.
    if (out.code === 0 || (out.code === 1 && !out.stderr)) return { state: out.code ? 'skipped' : 'passed', code: out.code, text }
    return { state: 'failed', why: 'exit', code: out.code, text }
  }

  return {
    /** Takes a due run whose routine has a check; false: it starts as always. */
    due(c: Command): boolean {
      if (c.type !== 'routine.run') return false
      const { routineId } = c.payload
      const r = one<Routine>(ctx.db, 'SELECT * FROM routines WHERE id = ?', routineId)
      const check = routineCheck(ctx.db, routineId)
      if (!r || !check || routineBusy(ctx.db, r)) return false
      if (going.has(routineId)) return true
      if (check.off) return checkEnded(ctx, routineId, { state: 'failed', why: 'confirm' }), true
      going.set(routineId, run(r, check.command, `check:${routineId}`).catch((e: unknown): RoutineCheckResult => ({ state: 'failed', why: 'start', text: String((e as Error)?.message ?? e) }))
        .then((end) => d.attempt(() => {
          going.delete(routineId)
          if (!end || ctx.closing()) return
          const now = one<Routine>(ctx.db, 'SELECT * FROM routines WHERE id = ?', routineId)
          // Paused, moved or edited meanwhile: the next tick asks again, as it is now.
          if (!now?.enabled || now.next_at !== r.next_at || routineCheck(ctx.db, routineId)?.command !== check.command) return
          if (end.state === 'passed') command(ctx, { ...c, payload: { ...c.payload, ...(check.give && end.text && { checkOutput: end.text }) } })
          else checkEnded(ctx, routineId, { state: end.state, ...(end.why && { why: end.why }), ...(end.code !== undefined && { code: end.code }), ...(end.text && { text: end.text.slice(-TEXT) }) })
        })))
      return true
    },
    async test(routineId: string): Promise<RoutineCheckResult | null> {
      const r = one<Routine>(ctx.db, 'SELECT * FROM routines WHERE id = ?', routineId)
      const check = r && routineCheck(ctx.db, routineId)
      const end = check ? await run(r, check.command, `check-test:${routineId}`) : null
      return end && { ...end, text: end.text.slice(-TEXT) }
    },
    drain: async (): Promise<void> => void (await Promise.all(going.values())),
  }
}
