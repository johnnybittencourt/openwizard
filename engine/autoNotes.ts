// The project log fills itself: when a round of work ends and no AI noted it, a short entry is written from what the engine
// already knows (request, answer, files, who handed what to whom, what failed). No model is asked.
import path from 'node:path'
import { relative } from '../shared/chat/tools.js'
import { format, type Key, type Lang } from '../shared/i18n/index.js'
import { ptBR } from '../shared/i18n/pt-BR.js'
import { DECIDED, DISCARDED } from '../shared/projectLog.js'
import { brainWriteAllowed } from '../shared/share.js'
import { maskSecrets, pastedSecret } from '../shared/secrets.js'
import { pick } from '../shared/settings.js'
import { appendLog } from './brain/log.js'
import { KnowledgeError, openVault } from './brain/vault.js'
import { tx, type Db } from './db.js'
import { type Conversation, Crash, type Delivery, type Failure, KV, type Message, type Turn } from './model.js'
import { forLog, hidePaths, redact } from './redact.js'
import { ACTIVE, getAgent, getConv, getProject, kvGet, kvSet, many, memoSession, one } from './rows.js'
import { guestOf } from './shares.js'
import { editedBy, goesOn, guestOfTurn, isAnswer, type StoreCtx, workerOf } from './store.js'

const WAIT_MS = 1_000 // one look for a burst of commits
const RETRY_MS = 60_000
const FROM_CHAT = /^\[Do chat "(.*)"\]\n/

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim()
function cut(s: string, max: number): string {
  const chars = [...s]
  return chars.length <= max ? s : `${chars.slice(0, max).join('').replace(/\s+\S*$/, '')}…`
}

/** Nothing secret and no path of this computer: notes are kept for good, and read by whoever the project is shared with. */
function safe(raw: string, folders: Record<string, string>): string {
  let s = maskSecrets(redact(raw.slice(0, 20_000)))
  for (let i = 0; i < 20; i++) {
    const found = pastedSecret(s)
    if (!found) break
    s = s.replaceAll(found, '<redacted>')
  }
  return hidePaths(s, folders)
}

/** "Not working: nothing failed" tells of no attempt. */
const NOTHING = /^(?:nada|nenhum\p{L}*|nothing|none)(?!\p{L})/iu
/** "Decided:", "What was discarded:" goes; "Redis did not work:" stays, it names what was dropped. */
const unlabel = (s: string): string => s.replace(/^[\p{L} /]{4,40}:\s+/u, (m) => {
  const label = m.replace(/^(?:o que|what)\s+(?:(?:foi|was|we|eu|você)\s+)?/iu, '')
  return DECIDED.exec(label)?.index === 0 || DISCARDED.exec(label)?.index === 0 ? '' : m
})

type Said = { done: string; decided: string[]; discarded: string[] }
/** The start of an answer, and its lines (or the lists under a heading) that say what was decided or dropped. */
export function readAnswer(md: string): Said {
  const out: Said = { done: '', decided: [], discarded: [] }
  let under: 'decided' | 'discarded' | null = null
  for (const raw of md.replace(/```[\s\S]*?(?:```|$)/g, '\n').split('\n')) {
    const text = oneLine(raw.replace(/^\s*(?:[-*+>]\s+|\d+[.)]\s+|#+\s+)+/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, ''))
    const heading = /^\s*#/.test(raw)
    const kind = DISCARDED.test(text) ? 'discarded' : DECIDED.test(heading ? `${text}:` : text) ? 'decided' : null
    if (!text) continue
    if (heading || (text.endsWith(':') && text.length < 60)) {
      under = kind
      continue
    }
    if (/^\s*\|/.test(raw) || /^[-=_*]{3,}$/.test(text)) continue
    const into = kind ?? (/^\s*(?:[-*+]|\d+[.)])\s/.test(raw) ? under : (under = null))
    if (kind === 'discarded' && NOTHING.test(unlabel(text))) continue
    // Of a long paragraph, from the sentence that says it on.
    const says = kind && text.length > 160 ? text.split(/(?<=[.!?;])\s+/) : [text]
    const from = Math.max(0, says.findIndex((x) => (kind === 'discarded' ? DISCARDED : DECIDED).test(x)))
    if (into) out[into].push(cut(unlabel(says.slice(from).join(' ')), 160))
    else if (out.done.length < 120) out.done = cut(`${out.done} ${text}`.trim(), 220)
  }
  return out
}

type Piece = { t: Turn; c: Conversation; d?: Delivery; m?: Message }
/** Why it did not end well, in the person's words, never a code of ours. */
const why = (t: Turn, lang: Lang): string => {
  const f = t.failure ? JSON.parse(t.failure) as Failure : null
  const known = `reason.${f?.class}`
  return known in ptBR ? format(lang, known as Key) : f?.message || format(lang, t.end_reason === 'cut' ? 'autoNote.cut' : 'worker.error')
}
const wasStopped = (t: Turn): boolean => t.stop_requested_at !== null || (t.state === 'interrupted' && t.end_reason !== 'cut' && t.end_reason !== 'uncertain')

/** What the AI said after its last step; its whole reply when it said nothing after it. */
function answerOf(db: Db, t: Turn): string {
  const m = one<Message>(db, `SELECT * FROM messages WHERE turn_id = ? AND author = 'agent' AND deleted_batch IS NULL`, t.id)
  const at = one<{ at: number | null }>(db, 'SELECT max(text_at) at FROM tool_calls WHERE turn_id = ?', t.id)?.at ?? 0
  return m ? m.text.slice(at).trim() || m.text.trim() : ''
}

/** Files the AI's own steps changed; when only commands ran, what the copy taken after the turn saw, if no other chat was at work there. */
function filesOf(db: Db, { t, c }: Piece): string[] {
  const own = [...editedBy(db, t.id, c.cwd).values()]
  if (own.length || !one(db, `SELECT 1 FROM tool_calls WHERE turn_id = ? AND (verb = 'command' OR name LIKE '%terminal\\_send' ESCAPE '\\') AND state = 'ok'`, t.id)
    || one(db, `SELECT 1 FROM turns x JOIN conversations y ON y.id = x.conversation_id WHERE x.id <> ? AND y.project_id IS ? AND x.created_at <= ?
      AND (x.ended_at IS NULL OR x.ended_at >= ?)`, t.id, c.project_id, t.ended_at, t.created_at)) return own
  return many<{ path: string }>(db, `SELECT f.path FROM turn_files f JOIN checkpoints k ON k.turn_id = f.turn_id WHERE f.turn_id = ? AND k.state = 'ok'`, t.id).map((f) => f.path)
}

/** The lines of one round of work, or null when it was only talk. */
function compose(db: Db, all: Piece[], lang: Lang): string | null {
  const c0 = all[0]!.c
  const project = c0.project_id ? getProject(db, c0.project_id)?.folder : undefined
  const folders = Object.fromEntries([...all.map((p) => p.c.cwd), ...(project ? [project] : [])].map((f) => [f, '.']))
  const clean = (s: string, max: number) => cut(oneLine(safe(s, folders)), max)
  const nameOf = (id: string | null | undefined) => (id && getAgent(db, id)?.name) || '?'
  let asked = '', done = ''
  const handed = new Map<string, { line: (how: string) => string; how: string }>()
  const failed: string[] = []
  const decided = new Set<string>(), discarded = new Set<string>(), files = new Set<string>()
  for (const p of all) {
    const { t, c, d, m } = p
    for (const f of filesOf(db, p)) files.add(safe(relative(f, c.cwd), folders))
    const answer = t.state === 'completed' ? answerOf(db, t) : ''
    const said = readAnswer(safe(answer, folders))
    for (const x of said.decided) decided.add(x)
    for (const x of said.discarded) discarded.add(x)
    // A routine is noted by its name: its message opens with what its check command or the web address calling it brought.
    const request = d?.origin === 'routine' && m?.author !== 'agent' ? c.title : m && m.deleted_batch === null && m.kind === 'text' ? m.text : ''
    const from = FROM_CHAT.exec(request)?.[1]
    const worker = workerOf(c.channel)
    const back = !!m && m.id.startsWith('worker:')
    const bot = d?.sender_kind === 'agent' && m?.author === 'agent' && m.agent_id !== t.agent_id && !isAnswer(db, d)
    const piece = !!worker || bot || (from !== undefined && !back)
    if (!piece && !back) asked ||= clean(request, 140)
    // The turn that carried it on (a retry, or the person's "send now") says how it ended.
    if (goesOn(db, t) || (t.end_reason === 'steered' && t.stop_requested_at === null)) continue
    if (piece) {
      if (t.state === 'completed' && !answer) continue // it chose to say nothing
      const by = worker ? nameOf(getConv(db, worker.worker_of)?.agent_id) : bot ? nameOf(m!.agent_id) : from!
      const mention = bot ? request.split('\n').find((l) => l.toLowerCase().includes(`@${nameOf(t.agent_id).toLowerCase()}`)) : undefined
      const task = clean(worker ? worker.task || c.title : mention ?? request.replace(FROM_CHAT, ''), 100)
      const how = t.state === 'completed' ? `${format(lang, 'autoNote.gave')}${said.done ? `, ${cut(said.done, 120)}` : ''}`
        : wasStopped(t) ? format(lang, 'autoNote.halted') : format(lang, 'autoNote.gaveUp', { why: clean(why(t, lang), 80) })
      const key = worker ? c.id : t.id
      handed.set(key, { line: handed.get(key)?.line ?? ((h) => format(lang, 'autoNote.handed', { from: clean(by, 40), to: clean(nameOf(t.agent_id), 40), task, how: h })), how })
      continue
    }
    if (t.state === 'completed') done = said.done || done
    else if (one(db, `SELECT 1 FROM tool_calls WHERE turn_id = ? AND verb NOT IN ('read','search') AND state <> 'denied'`, t.id)) {
      const text = clean(request || c.title, 140)
      failed.push(wasStopped(t) ? format(lang, 'autoNote.stopped', { text }) : format(lang, 'autoNote.failed', { why: clean(why(t, lang), 80), text }))
      if (asked === text) asked = ''
    }
  }
  if (!files.size && !handed.size && !failed.length && !decided.size && !discarded.size) return null
  const names = [...files].map((f) => (path.isAbsolute(f) ? path.basename(f) : f)), pieces = [...handed.values()]
  const more = (n: number) => (n > 0 ? [`+${n}`] : [])
  const about = names.length > 0 && names.length <= 2 ? ` (${names.join(', ')})` : '' // an older line is shown alone, without its files
  return [
    ...(asked ? [format(lang, 'autoNote.asked', { text: asked })] : []),
    ...pieces.slice(0, 6).map((p) => p.line(p.how)), ...more(pieces.length - 6),
    ...(done ? [format(lang, 'autoNote.done', { text: done })] : []),
    ...[...decided].slice(0, 3).map((text) => format(lang, 'autoNote.decided', { text })),
    ...[...discarded].slice(0, 3).map((text) => format(lang, 'autoNote.discarded', { text: names.some((f) => text.includes(path.basename(f))) ? text : text + about })),
    ...failed.slice(-3),
    ...(names.length ? [format(lang, 'autoNote.files', { list: [...names.slice(0, 6), ...more(names.length - 6)].join(', ') })] : []),
  ].map((l) => `- ${l}`).join('\n')
}

/** The chats above this one, itself first: whoever handed the work down hears how it ended and may note it. */
function chain(db: Db, c: Conversation): Conversation[] {
  const out = [c]
  for (let up = workerOf(c.channel); up;) {
    const next = getConv(db, up.worker_of)
    if (!next || next.project_id !== c.project_id || out.some((x) => x.id === next.id)) break
    out.push(next)
    up = workerOf(next.channel)
  }
  return out
}
/** An AI noted this turn itself: in it, or later in its chat or in one that waited for it. */
const noted = (db: Db, { t, c }: Piece): boolean => !!one(db, `SELECT 1 FROM turns u JOIN tool_calls x ON x.turn_id = u.id
  WHERE u.conversation_id IN (SELECT value FROM json_each(?)) AND x.state = 'ok' AND x.name LIKE '%log\\_entry' ESCAPE '\\'
  AND (x.started_at >= ? OR (u.id = ? AND u.state = 'completed')) LIMIT 1`, JSON.stringify(chain(db, c).map((x) => x.id)), t.ended_at, t.id)
const busy = (db: Db, chats: string[], turns: string[]): boolean => !!one(db, `SELECT 1 FROM turns WHERE conversation_id IN (SELECT value FROM json_each(?1)) AND state IN ${ACTIVE}
  UNION ALL SELECT 1 FROM deliveries WHERE conversation_id IN (SELECT value FROM json_each(?1)) AND (state IN ('starting','running') OR (state = 'queued' AND hold_reason IS NULL))
  UNION ALL SELECT 1 FROM checkpoints WHERE turn_id IN (SELECT value FROM json_each(?2)) AND state = 'pending' LIMIT 1`, JSON.stringify(chats), JSON.stringify(turns))

function stamp(ms: number): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** A guest's request is noted only in the project they share, while they are in it and may write there. The owner's always is. */
function guestMayNote(db: Db, t: Turn, c: Conversation): boolean {
  const id = guestOfTurn(db, t)
  if (id === null) return true
  const g = guestOf(db, id)
  return g !== null && g.targetId === c.project_id && brainWriteAllowed(g.scopes)
}

/** Notes every round of work that is over. A round: the turns left since the last look in one chat and the tasks split from it. */
export function writeAutoNotes(ctx: StoreCtx): void {
  const { db } = ctx
  const ids = kvGet<string[]>(db, KV.autoNotes) ?? []
  if (!ids.length || !ctx.dataDir) return
  const { prefs, lang } = ctx.settings()
  const over = new Set<string>()
  const rounds = new Map<string, { chats: Set<string>; pieces: Piece[] }>()
  for (const id of ids) {
    const t = one<Turn>(db, 'SELECT * FROM turns WHERE id = ?', id)
    const c = t && getConv(db, t.conversation_id)
    // What the person deleted is not kept here.
    if (!t || !c || c.deleted_at !== null || pick(prefs, 'autoNotes') === false || memoSession(db, t) || !guestMayNote(db, t, c)) {
      over.add(id)
      continue
    }
    const up = chain(db, c), root = up.at(-1)!.id
    const round = rounds.get(root) ?? { chats: new Set(), pieces: [] }
    for (const x of up) round.chats.add(x.id)
    const d = one<Delivery>(db, 'SELECT * FROM deliveries WHERE id = ?', t.delivery_id)
    round.pieces.push({ t, c, d, m: d?.message_id ? one<Message>(db, 'SELECT * FROM messages WHERE id = ?', d.message_id) : undefined })
    rounds.set(root, round)
  }
  let error: unknown
  for (const [root, { chats, pieces }] of rounds) {
    if (busy(db, [...chats], pieces.map((p) => p.t.id))) continue
    try {
      const left = pieces.filter((p) => !noted(db, p)).sort((a, b) => a.t.created_at - b.t.created_at)
      const text = left.length ? compose(db, left, lang) : null
      if (text) {
        const c = getConv(db, root)!
        const v = openVault({ data: ctx.dataDir, chats: ctx.chatsDir }, c.project_id ?? 'geral')
        // The time is the turn's and the text comes from the database: after a crash the same entry comes out, and is not written twice.
        appendLog(v, lang, { heading: stamp(Math.max(...left.map((p) => p.t.ended_at ?? 0))), text, force: true, agentId: c.agent_id, conversationId: c.id }, true)
      }
    } catch (e) {
      if (e instanceof Crash) throw e
      if (!(e instanceof KnowledgeError)) {
        error = e
        continue
      }
      console.error('[notes]', forLog(e.message)) // this log takes no more text (its size, its encoding): asking again changes nothing
    }
    for (const p of pieces) over.add(p.t.id)
  }
  if (over.size) tx(db, () => kvSet(db, KV.autoNotes, (kvGet<string[]>(db, KV.autoNotes) ?? []).filter((id) => !over.has(id))))
  if (error) throw error
}

export function createAutoNotes(ctx: StoreCtx): { check(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  const later = (ms: number) => {
    timer = setTimeout(() => {
      timer = undefined
      if (stopped || ctx.closing()) return
      try {
        writeAutoNotes(ctx)
      } catch (e) {
        console.error('[notes]', forLog(e))
        if (!(e instanceof Crash)) later(RETRY_MS) // a full disk: what was not written stays in the queue
      }
    }, ms)
    timer.unref()
  }
  return {
    check() {
      if (!timer && !stopped && !ctx.closing() && kvGet<string[]>(ctx.db, KV.autoNotes)?.length) later(WAIT_MS)
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
