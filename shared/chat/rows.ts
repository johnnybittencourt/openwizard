// Messages + turns + tools -> timeline rows. Pure: the UI renders these, tests check them.
import { guestMessage } from '../guestMessage.js'
import { format, type Key, type Lang, type Vars } from '../i18n/index.js'
import { ptBR } from '../i18n/pt-BR.js'
import type { pt } from '../i18n/e2/timeline.js'
import { countsAsUnread, type AttentionView, type MessageView, type QueueItemView, type RewindView, type ToolVerb, type ToolView,
  type TurnSummaryView, type TurnView } from '../views.js'
import { isNeutralTool, stepLabel, toolVerb } from './tools.js'
import { turnsAtWork } from '../threadState.js'

export type TlKey = keyof typeof pt
export const tx = (lang: Lang, k: TlKey | Key, v?: Vars): string => format(lang, k as Key, v)

/** The part of the store's Conv the rows read (structural, so tests pass plain objects). */
export type RowsIn<P extends { messageId: string; at: number }> = { messages: MessageView[]
  turns: Record<string, TurnSummaryView>; tools: Record<string, ToolView[]>; attention: Record<string, AttentionView>
  turn: TurnView | null; active?: TurnView[]; unreadFrom: number | null /* null: no line */; pending: P[]
  queue?: QueueItemView[] /* queued messages live in the tray, not here */; rewind?: RewindView | null }
export type RowsOpts = { lang: Lang; openFolds: ReadonlySet<string>; now: number }

export type Item = { k: 'text'; key: string; text: string } | { k: 'tool'; key: string; tool: ToolView }
  | { k: 'group'; key: string; tools: ToolView[]; label: string; failed: number }
  | { k: 'approval'; key: string; a: AttentionView }
  | { k: 'steer'; key: string; m: MessageView } /* "Guiar agora" that went into this turn while it worked */
  | { k: 'question'; key: string; a: AttentionView } /* the composer answers it; here: waiting, or what was asked and answered */
export type TurnRow = { k: 'turn'; key: string; id: string; sum: TurnSummaryView | null; m: MessageView | null
  active: boolean; items: Item[]; fold: string | null /* the sentence when foldable */; folded: boolean
  header: string | null /* "4 passos · 41 s" on an open fold */; mark: 'done' | 'stopped' | 'restarted' | 'partial' | null /* its icon */; loading: boolean; at: number; cont: boolean
  files: number | null /* files its restore point says changed: "3 arquivos mudaram ›" after the sentence */
  restarted: boolean /* ended so a steer could start over */; stopped: boolean /* the person stopped it ("Você parou aqui.") */; plan: boolean
  partial: boolean /* "Parte feita": some work ended ok, but the turn did not end well */ }
export type Steered = 'native' | 'restart'
export type Row<P = never> = { k: 'day'; key: string; label: string } | { k: 'unread'; key: string }
  | { k: 'notice'; key: string; m: MessageView }
  | { k: 'person'; key: string; m: MessageView; cont: boolean; start: boolean /* "Editar a partir daqui" */; steered: Steered | null }
  | { k: 'pending'; key: string; p: P; cont: boolean } | TurnRow
  | { k: 'rewound'; key: string; m: MessageView; undo: string | null /* batch id while Desfazer still works */ }
  | { k: 'forked'; key: string; m: MessageView } | { k: 'worktree'; key: string; m: MessageView }
  | { k: 'switch'; key: string; from: AiPick; to: AiPick } /* the AI/model changed since the turn before: "Codex gpt-5 → Claude sonnet" */
export type AiPick = { provider: string; model: string }

const BLOCK_MS = 5 * 60_000
const ACTIVE = new Set(['starting', 'running', 'stopping'])
const EXPLORE = new Set<ToolVerb>(['read', 'search'])
const ORDER: ToolVerb[] = ['read', 'search', 'edit', 'create', 'command', 'web', 'agent', 'other']
const PRIO: ToolVerb[] = ['edit', 'command', 'read', 'search', 'create', 'web', 'agent', 'other']

/** "41 s", "3m 12s", "1h 4m". */
export function dur(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`
}
/** Tool line duration: "1,2 s" under 10 s, else like dur(). */
export const toolDur = (ms: number, lang: Lang): string =>
  ms < 10_000 ? `${(ms / 1000).toLocaleString(lang, { maximumFractionDigits: 1, minimumFractionDigits: 1 })} s` : dur(ms)
/** "0:42", "12:05". */
export const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** The hour cycle the person chose ("Formato de hora"): the UI sets it once, undefined lets the language decide. */
export const clockStyle: { hour12: boolean | undefined } = { hour12: undefined }

/** "14:02". */
export const hhmm = (ms: number, lang: string): string => new Date(ms).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit', hour12: clockStyle.hour12 })

/** "Hoje 14:02", "Ontem 09:10", "28 de out., 13:11" (year when not this year). */
export function dayLabel(at: number, now: number, lang: Lang): string {
  const d = new Date(at)
  const time = hhmm(at, lang)
  const today = new Date(now)
  const yesterday = new Date(now - 86_400_000)
  if (d.toDateString() === today.toDateString()) return tx(lang, 'tl.today', { time })
  if (d.toDateString() === yesterday.toDateString()) return tx(lang, 'tl.yesterday', { time })
  return d.toLocaleString(lang, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
    ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) })
}

const list = (lang: Lang, parts: string[]) => new Intl.ListFormat(lang, { type: 'conjunction' }).format(parts)

/** "leu 4 arquivos e rodou 2 comandos": at most two actions (edit and command first), the rest as "fez mais N ações". */
export function sentence(counts: Partial<Record<ToolVerb, number>>, lang: Lang, denied = 0): string {
  const c: Partial<Record<ToolVerb, number>> = { ...counts, other: (counts.other ?? 0) + (counts.mcp ?? 0) }
  const pick = PRIO.filter((v) => c[v]).slice(0, 2)
  const rest = PRIO.filter((v) => !pick.includes(v)).reduce((s, v) => s + (c[v] ?? 0), 0)
  const parts = ORDER.filter((v) => pick.includes(v)).map((v) => tx(lang, `tl.act.${v}` as TlKey, { n: c[v]! }))
  if (rest) parts.push(tx(lang, 'tl.more', { n: rest }))
  if (denied) parts.push(tx(lang, 'tl.act.denied', { n: denied }))
  return list(lang, parts)
}

/** "Explorando: 3 leituras, 2 buscas" (live) / "Explorou: …". */
export function groupLabel(tools: ToolView[], lang: Lang, live = tools.some((t) => t.state === 'running')): string {
  const reads = tools.filter((t) => t.verb === 'read').length
  const searches = tools.length - reads
  const parts = [reads && tx(lang, 'tool.reads', { n: reads }), searches && tx(lang, 'tool.searches', { n: searches })].filter(Boolean) as string[]
  return tx(lang, live ? 'tool.exploring' : 'tool.explored', { list: list(lang, parts) })
}

/** Another chat's message (`[Do chat "X"]\n…`): the source chat title and Markdown body; null for what a person typed. */
export function fromChatMessage(raw: string): { chat: string; text: string } | null {
  const m = /^\[Do chat "(.*)"\]\n/.exec(raw)
  return m ? { chat: m[1]!, text: raw.slice(m[0].length) } : null
}

/** Friendly wording for a working task's step ("fileChange: loja.js" -> "Editando loja.js"); unknown tools keep their text. */
export function friendlyStep(step: string, lang: Lang): string {
  const i = step.indexOf(': ')
  const name = i >= 0 ? step.slice(0, i) : step
  const target = i >= 0 ? step.slice(i + 2).trim() : ''
  const verb = toolVerb(name, 'other')
  if (verb === 'other' || verb === 'mcp') return step
  const word = tx(lang, `tool.running.${verb}`)
  return target ? `${word} ${target}` : word
}

/** A run of steps: what it does now while live ("Rodando npm test · 14 passos"), else "Leu 1 arquivo e rodou 13 comandos · 1,8 s". */
function workLabel(tools: ToolView[], lang: Lang, last: boolean /* the turn works and nothing came after: between two steps the line stays */): string {
  const now = tools.findLast((t) => t.state === 'running') ?? (last ? tools.at(-1) : undefined)
  if (tools.every((t) => EXPLORE.has(t.verb))) return groupLabel(tools, lang, !!now)
  if (now) {
    const v = now.verb === 'mcp' ? 'other' : now.verb
    const what = v === 'other' ? stepLabel(now.name, now.target) : now.target ?? ''
    return `${tx(lang, `tool.running.${v}`)} ${what}`.trim().slice(0, 160) + ` · ${tx(lang, 'tool.steps', { n: tools.length })}`
  }
  const denied = tools.filter((t) => t.state === 'denied').length
  const counts: Partial<Record<ToolVerb, number>> = {}
  for (const t of tools) if (t.state !== 'denied') counts[t.verb] = (counts[t.verb] ?? 0) + 1
  const s = sentence(counts, lang, denied)
  const ms = tools.reduce((a, t) => a + (t.endedAt ? t.endedAt - t.startedAt : 0), 0)
  return s.charAt(0).toUpperCase() + s.slice(1) + (ms >= 100 ? ` · ${toolDur(ms, lang)}` : '')
}

/** Text segments and tool rows interleaved by textAt; approvals after their tool; questions at their tool's place (that tool may
 *  be hidden); a steer right after the tool that was running when it was sent; >= 2 consecutive tools are one row, however many a big task
 *  runs. Delegated work keeps its own. */
function items(turnId: string, text: string, all: ToolView[], tools: ToolView[], pending: AttentionView[], questions: AttentionView[],
  steers: MessageView[], lang: Lang, active: boolean): Item[] {
  const raw: Item[] = []
  let pos = 0
  const addText = (to: number) => {
    const seg = text.slice(pos, to)
    if (seg.trim()) raw.push({ k: 'text', key: `${turnId}:x${pos}`, text: seg })
    pos = Math.max(pos, to)
  }
  let s = 0
  const addSteers = (before: number) => {
    for (; s < steers.length && steers[s]!.createdAt < before; s++) raw.push({ k: 'steer', key: `s:${steers[s]!.id}`, m: steers[s]! })
  }
  const shown = new Set(tools.map((t) => t.id))
  type Step = { tool: ToolView; at: number } | { q: AttentionView; at: number }
  const seq: Step[] = [...tools.map((tool) => ({ tool, at: tool.textAt })),
    ...questions.filter((a) => !shown.has(a.toolId ?? '')).map((q) => ({ q, at: all.find((t) => t.id === q.toolId)?.textAt ?? text.length }))]
    .sort((a, b) => a.at - b.at)
  const placed = new Set<string>()
  for (const st of seq) {
    if ('q' in st) {
      addText(Math.min(st.at, text.length))
      raw.push({ k: 'question', key: `q:${st.q.id}`, a: st.q })
      continue
    }
    const t = st.tool
    addSteers(t.startedAt) // sent while the previous tool ran: read before the text that leads to this one
    addText(Math.min(t.textAt, text.length))
    raw.push({ k: 'tool', key: `${turnId}:${t.id}`, tool: t })
    for (const a of pending.filter((a) => a.toolId === t.id)) raw.push({ k: 'approval', key: `a:${a.id}`, a }), placed.add(a.id)
    for (const a of questions.filter((a) => a.toolId === t.id)) raw.push({ k: 'question', key: `q:${a.id}`, a })
  }
  addSteers(Infinity)
  addText(text.length)
  for (const a of pending.filter((a) => !placed.has(a.id))) raw.push({ k: 'approval', key: `a:${a.id}`, a })
  const out: Item[] = []
  for (let i = 0; i < raw.length; ) {
    let j = i
    while (j < raw.length) {
      const r = raw[j]!
      if (r.k !== 'tool' || r.tool.verb === 'agent') break
      j++
    }
    if (j - i >= 2) {
      const g = raw.slice(i, j).map((r) => (r as Extract<Item, { k: 'tool' }>).tool)
      out.push({ k: 'group', key: `${turnId}:g:${g[0]!.id}`, tools: g, label: workLabel(g, lang, active && j === raw.length),
        failed: g.filter((t) => t.state === 'failed').length })
      i = j
    } else out.push(raw[i++]!)
  }
  return out
}

/** How a person message steered: the snapshot says on the message, a live one on its delivery (the engine's one rule).
 *  null for a plain send. */
export const steerOf = (m: MessageView, q: Pick<QueueItemView, 'steered'> | undefined): Steered | null => m.steered ?? q?.steered ?? null
/** The turn that was working when `at` happened (one lane per conversation): the newest one started before it. */
function runningAt(turns: Record<string, TurnSummaryView>, at: number): string | null {
  let best: TurnSummaryView | null = null
  for (const t of Object.values(turns))
    if (t.startedAt <= at && (t.endedAt == null || at <= t.endedAt) && (!best || t.startedAt > best.startedAt)) best = t
  return best?.id ?? null
}
const noticeCode = (m: MessageView) => (m.meta as { code?: string }).code

type Entry = { pos: number; at: number; by?: number /* sort time, when not at */; m?: MessageView; turn?: string; p?: unknown }

export function rows<P extends { messageId: string; at: number }>(c: RowsIn<P>, o: RowsOpts): Row<P>[] {
  const queue = c.queue ?? []
  const waiting = new Set(queue.flatMap((q) => (q.state === 'queued' && q.messageId ? [q.messageId] : [])))
  const del = new Map(queue.flatMap((q) => (q.messageId ? [[q.messageId, q] as const] : [])))
  const msgs = c.messages.filter((m) => !waiting.has(m.id)) // in the tray until they start
  const byN = new Map(msgs.map((m) => [m.n, m]))
  const reply = new Map<string, MessageView>()
  for (const m of msgs) if (m.author === 'agent' && m.turnId) reply.set(m.turnId, m)
  const live = new Set(turnsAtWork(c).flatMap((t) => (ACTIVE.has(t.state) ? [t.id] : [])))
  const ids = new Set([...Object.keys(c.turns), ...Object.keys(c.tools), ...reply.keys(), ...live])

  // Native steers are drawn inside the turn they joined; a restart steer keeps its own bubble, with a subline.
  const steered = new Map<string, Steered>()
  const steers = new Map<string, MessageView[]>()
  for (const m of msgs) {
    const how = m.author === 'person' ? steerOf(m, del.get(m.id)) : null
    if (!how) continue
    steered.set(m.id, how)
    const into = how === 'native' ? (del.get(m.id)?.turnId ?? runningAt(c.turns, m.createdAt)) : null
    if (into && ids.has(into)) steers.set(into, [...(steers.get(into) ?? []), m])
  }
  const inside = new Set([...steers.values()].flat().map((m) => m.id))

  const entries: Entry[] = []
  for (const m of msgs) {
    if (m.kind === 'handoff') continue // ponytail: "Contexto passado" line in E4
    if (m.author === 'agent' && m.turnId) continue // drawn inside its turn (a fork's copied replies too: no turn row needed)
    if (inside.has(m.id)) continue
    entries.push({ pos: m.n, at: m.createdAt, m })
  }
  const lastN = msgs.at(-1)?.n ?? 0
  for (const id of ids) {
    const sum = c.turns[id] ?? null
    const m = reply.get(id)
    if (sum?.kind === 'compact' && !m && sum.state === 'completed') continue // its notice says what it did
    // A turn that came live has no anchor: it sits after what was written before it started (its reply can be newer than
    // the messages queued while it ran). A snapshot anchor off this page falls back to the reply.
    const anchor = sum?.anchorN != null ? (byN.has(sum.anchorN) ? sum.anchorN : m?.n) : sum ? undefined : m?.n
    const at = sum?.startedAt ?? m?.createdAt ?? o.now
    const pos = anchor != null ? anchor + 0.5
      : sum ? (msgs.filter((x) => x.createdAt <= at && !inside.has(x.id)).at(-1)?.n ?? 0) + 0.5 : lastN + 0.5
    entries.push({ pos, at, turn: id })
  }
  // Turns run one after another, so a later one never reads above an earlier one; and a person message reads right before
  // the first turn that took it (a failed try, retried or sent to a fallback, reads after it). A restart message is taken
  // before the queue it jumped, though the queued ones have lower n. Notices go by time too: a fallback notice, written when
  // the first try failed, reads before the turn that took over, though that turn's anchor is the older message.
  const took = new Map<string, Entry>()
  let floor = -Infinity
  const timed = (x: Entry) => (x.turn ? !!c.turns[x.turn] : x.m?.author === 'system' && noticeCode(x.m) !== 'forked')
  for (const e of entries.filter(timed).sort((a, b) => a.at - b.at)) (floor = e.pos = Math.max(e.pos, floor)), e.turn && took.set(e.turn, e)
  for (const e of entries) {
    const t = e.m?.author === 'person' ? took.get(e.m.deliveredIn ?? del.get(e.m.id)?.firstTurnId ?? del.get(e.m.id)?.turnId ?? '') : undefined
    if (t) (e.pos = t.pos), (e.by = t.at - 0.5)
  }
  // A fork's "Copiada de…" is written after the copies but reads first.
  const first = msgs[0]?.createdAt
  for (const e of entries) if (e.m && noticeCode(e.m) === 'forked') (e.pos = -Infinity), (e.at = Math.min(e.at, first ?? e.at))
  entries.sort((a, b) => a.pos - b.pos || (a.by ?? a.at) - (b.by ?? b.at))
  // A batch (person messages one turn took together) reads in its queue order, which a move may have changed. Live, the
  // order is on the delivery until the message carries it.
  const qpos = (m: MessageView | undefined) => (m?.author === 'person' ? (m.qpos ?? del.get(m.id)?.pos) : undefined)
  const batched = (e: Entry | undefined) => qpos(e?.m) != null
  for (let i = 0; i < entries.length; i++) {
    if (!batched(entries[i])) continue
    let j = i
    while (batched(entries[j + 1])) j++
    if (j > i) entries.splice(i, j - i + 1, ...entries.slice(i, j + 1).sort((a, b) => qpos(a.m)! - qpos(b.m)! || a.pos - b.pos))
    i = j
  }
  // "Editar a partir daqui" sits on the first message a turn took. The snapshot marks it; for messages that came live it is
  // read from the order: the lowest n of the person messages right before a turn.
  // ponytail: a page cut inside a batch can mark its first visible message; the engine then refuses with not_first.
  const starts = new Set(msgs.filter((m) => m.turnStart).map((m) => m.id))
  let run: MessageView[] = []
  for (const e of entries) {
    if (e.m?.author === 'person') run.push(e.m)
    else {
      const low = e.turn && c.turns[e.turn] && run.length && !run.some((m) => m.turnStart) // a fork's copies: no turn
        ? run.reduce((a, b) => (b.n < a.n ? b : a)) : null
      if (low && steered.get(low.id) !== 'native') starts.add(low.id)
      run = []
    }
  }
  for (const p of c.pending) entries.push({ pos: Infinity, at: p.at, p })

  const out: Row<P>[] = []
  let day = ''
  let prev: { who: string; at: number } | null = null
  let unread = false
  let lastAi: (AiPick & { agent: string }) | null = null
  // Agents taking turns back and forth (A, B, A) is a channel, not a switch: only a model change within one agent divides there.
  const seq = entries.flatMap((e) => (e.turn ? [turnAi(c, e.turn)?.agent ?? ''] : [])).filter((a, i, l) => a !== l[i - 1])
  const channel = new Set(seq).size < seq.length
  let told = false // a takeover notice or handoff row since the last turn already shows the switch
  let runAt = -1 // where the person messages right before the next turn start: the divider goes above them
  for (const e of entries) {
    const d = new Date(e.at).toDateString()
    if (d !== day) out.push({ k: 'day', key: `d:${e.at}`, label: dayLabel(e.at, o.now, o.lang) }), (day = d), (prev = null)
    const working = turnsAtWork(c).find((t) => t.id === e.turn)
    const turnAgent = e.turn ? (reply.get(e.turn)?.agentId ?? c.turns[e.turn]?.agentId ?? working?.agentId ?? '') : ''
    const turnProv = e.turn ? (c.turns[e.turn]?.provider ?? working?.provider ?? '') : ''
    const who = e.turn ? `a:${turnAgent}:${turnProv}` : e.p ? 'person:' : e.m?.author === 'person' ? `person:${guestMessage(e.m.text)?.name ?? ''}:${e.m.authorDevice?.id ?? ''}` : ''
    const cont = !!who && !!prev && prev.who === who && e.at - prev.at < BLOCK_MS
    prev = who ? { who, at: e.at } : null
    const um = e.turn ? reply.get(e.turn) : e.m
    if (!unread && um && c.unreadFrom != null && countsAsUnread(um) && um.n > c.unreadFrom) out.push({ k: 'unread', key: 'unread' }), (unread = true)
    if (e.turn) {
      const ai = turnAi(c, e.turn)
      if (ai && lastAi && (ai.provider !== lastAi.provider || ai.model !== lastAi.model) && !told && !(channel && ai.agent !== lastAi.agent)) {
        const at = runAt >= 0 ? runAt : out.length
        out.splice(at, 0, { k: 'switch', key: `sw:${e.turn}`, from: { provider: lastAi.provider, model: lastAi.model },
          to: { provider: ai.provider, model: ai.model } })
      }
      if (ai) lastAi = ai
      told = false
    } else if (e.m && (e.m.kind === 'handoff' || noticeCode(e.m) === 'fallback')) told = true
    if (e.p || e.m?.author === 'person') { if (runAt < 0) runAt = out.length } else runAt = -1
    if (e.p) out.push({ k: 'pending', key: (e.p as P).messageId, p: e.p as P, cont })
    else if (e.m) out.push(e.m.author === 'person'
      ? { k: 'person', key: e.m.id, m: e.m, cont, start: starts.has(e.m.id), steered: steered.get(e.m.id) ?? null }
      : notice<P>(e.m, c.rewind ?? null))
    else out.push(turnRow(c, e.turn!, reply.get(e.turn!) ?? null, live.has(e.turn!), e.at, cont, steers.get(e.turn!) ?? [], o))
  }
  return out
}

/** The AI a turn ran on (its own summary, else the live turn); null when unknown. */
function turnAi<P extends { messageId: string; at: number }>(c: RowsIn<P>, id: string): (AiPick & { agent: string }) | null {
  const sum = c.turns[id]
  const live = turnsAtWork(c).find((t) => t.id === id)
  const provider = sum?.provider ?? live?.provider
  return provider ? { provider, model: sum?.model ?? live?.model ?? '', agent: sum?.agentId ?? live?.agentId ?? '' } : null
}

/** A notice's stored params as the person reads them: provider names, the reason in words with its time ("Codex com erro
 *  até 22:27"), the time, and the provider when there is no model. */
export function noticeVars(lang: Lang, p: Vars, name: (provider: string) => string, time: (ms: number) => string): Vars {
  const v: Vars = { ...p }
  for (const k of ['provider', 'from', 'to']) if (typeof p[k] === 'string') v[k] = name(p[k])
  const until = typeof p.until === 'number' && p.until > 0 ? time(p.until) : null
  if (until) v.time = until
  const why = `reason.${p.reason}`
  if (why in ptBR) v.reason = until ? format(lang, 'reason.until', { reason: format(lang, why as Key), time: until }) : format(lang, why as Key)
  if ('model' in p) v.model = p.model || v.provider || ''
  return v
}

/** Notices with a row of their own: the rewind (with Desfazer while it still works), the fork's origin, the worktree card. */
function notice<P>(m: MessageView, rw: RewindView | null): Row<P> {
  const code = noticeCode(m)
  if (code === 'rewound') {
    const batch = (m.meta as { params?: { batchId?: unknown } }).params?.batchId
    return { k: 'rewound', key: m.id, m, undo: rw?.undoable && typeof batch === 'string' && rw.batchId === batch ? batch : null }
  }
  if (code === 'forked' || code === 'worktree') return { k: code, key: m.id, m }
  return { k: 'notice', key: m.id, m }
}

function turnRow<P extends { messageId: string; at: number }>(c: RowsIn<P>, id: string, m: MessageView | null, live: boolean,
  at: number, cont: boolean, steers: MessageView[], o: RowsOpts): TurnRow {
  const sum = c.turns[id] ?? null
  const active = live || (!!sum && ACTIVE.has(sum.state))
  const mine = Object.values(c.attention).filter((a) => a.turnId === id)
  const pending = mine.filter((a) => a.state === 'pending')
  const questions = mine.filter((a) => a.kind === 'question').sort((a, b) => a.expiresAt - b.expiresAt)
  const asked = new Set(questions.map((a) => a.toolId))
  const all = c.tools[id]
  // The question tool itself is not drawn: its question row says it all.
  const tools = (all ?? []).filter((t) => !isNeutralTool(t.name) && !asked.has(t.id)).sort((a, b) => a.textAt - b.textAt || a.startedAt - b.startedAt)
  const text = m?.text ?? ''
  const foldable = !!sum && !active && sum.state !== 'failed' && !pending.length && sum.steps >= 1
  // Killed: it did not stop in time after Parar (a restart that had to kill ends 'steered').
  const stopped = !active && (sum?.endReason === 'stopped' || sum?.endReason === 'killed')
  // Work steps that ended ok (counts already leave out denied and cut). A restart (steered) stays neutral; a completed turn
  // with only failed steps too (the agents retry failures; the red row says so).
  const ran = sum ? Object.values(sum.counts).reduce((a, b) => a + (b ?? 0), 0) - sum.failed : 0
  const partial = !active && !!sum && ran > 0 && ((sum.state === 'interrupted' && sum.endReason !== 'steered') || sum.state === 'failed'
    || (sum.state === 'completed' && sum.denied > 0))
  const took = dur((sum?.endedAt ?? o.now) - (sum?.startedAt ?? o.now))
  const files = sum?.cp?.state === 'ok' && sum.cp.files > 0 ? sum.cp.files : null
  // The sentence stays when the restore point arrives (a second later): the files part only joins the line.
  // A turn whose only tools were cut has nothing to tell after the time: no dangling separator.
  const did = foldable ? sentence(sum.counts, o.lang, sum.denied) : ''
  const fold = foldable ? [tx(o.lang, stopped ? 'tl.stoppedAfter' : 'tl.worked', { d: took }), did].filter(Boolean).join(' · ') : null
  const folded = foldable && !o.openFolds.has(id)
  const tailAt = Math.min(sum?.lastTextAt ?? 0, text.length)
  const tail: Item[] = text.slice(tailAt).trim() ? [{ k: 'text', key: `${id}:x${tailAt}`, text: text.slice(tailAt) }] : []
  const loading = foldable && !folded && !all
  // Folded, the person's own words stay in sight: what they steered and what they answered.
  const kept: Item[] = [...steers.map((x): Item => ({ k: 'steer', key: `s:${x.id}`, m: x })),
    ...questions.map((a): Item => ({ k: 'question', key: `q:${a.id}`, a }))]
  return { k: 'turn', key: `t:${id}`, id, sum, m, active, at, cont, fold, folded, loading, files,
    restarted: !active && sum?.endReason === 'steered', stopped, plan: !!sum?.plan, partial,
    header: foldable && !folded ? `${tx(o.lang, 'tl.steps', { n: sum.steps })} · ${took}` : null,
    // A check only for a turn that ended on its own; one cut by a stop or a steer says so (none after a failed or refused step).
    mark: !foldable ? null : partial ? 'partial' : sum.state !== 'completed' ? (sum.endReason === 'steered' ? 'restarted' : 'stopped') : sum.failed || sum.denied ? null : 'done',
    items: folded || loading ? [...kept, ...tail]
      : items(id, text, all ?? [], tools, pending.filter((a) => a.kind !== 'question'), questions, steers, o.lang, active) }
}
