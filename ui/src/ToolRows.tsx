// Agent activity inside a turn card: tool lines, groups, shell/diff blocks, steers, questions, fold, turn summary card, loop notice, active turn header and the end line.
import { guestMessage } from '../../shared/guestMessage.js'
import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { kindCounts, loopOf } from '../../shared/chat/activity.js'
import { clock, hhmm, toolDur, type Item, type TurnRow } from '../../shared/chat/rows.js'
import { computeTimeSplit } from '../../shared/chat/timeSplit.js'
import type { Key } from '../../shared/i18n/index.js'
import type { AgentView, AnswerView, AttentionView, MessageView, QuestionView, ToolDetail, ToolView, TurnEndReason, TurnView } from '../../shared/views.js'
import { editPairs, middleEllipsis, toolTitle } from '../../shared/chat/tools.js'
import { streamedText, type StreamingMode } from '../../shared/chat/visibility.js'
import { useSetting } from './settingsStore.js'
import { Approval } from './Approval.js'
import { fileKind } from './FileChip.js'
import { useT } from './i18n.js'
import { AlertIcon, BanIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, CommentIcon, CopyIcon, EyeIcon, FileDiffIcon, FileIcon, FilePlusIcon, GlobeIcon, HammerIcon, ListChecksIcon, PencilIcon, PlugIcon,
  RobotIcon, RotateCcwIcon, SearchIcon, StopIcon, TerminalIcon, XIcon } from './icons.js'
import { Markdown } from './Markdown.js'
import { openChatTarget, openChatTargetMenu } from './openChatTarget.js'
import { usePrefs } from './prefs.js'
import { askKind } from '../../shared/share.js'
import { optionText, useWaitsOwner } from './Questions.js'
import { copyText, openChanges, openTool, stop, useStore } from './store.js'

/** Mudanças on a turn, or on one tool's restore point. */
export const showChanges = (convId: string, turnId: string, toolId?: string) =>
  openChanges(convId, { turnId, ...(toolId && { toolId }) })

// Open folds, groups and find reveals per conversation ("r:<id>" = opened by find). Kept until the app reloads.
const sets = new Map<string, Set<string>>()
const subs = new Set<() => void>()
const EMPTY: ReadonlySet<string> = new Set()
const put = (convId: string, s: Set<string>) => (sets.set(convId, s), subs.forEach((f) => f()))
export function toggleFold(convId: string, key: string, also: string[] = []): void {
  const s = new Set(sets.get(convId))
  if (s.delete(key)) also.forEach((k) => s.delete(k))
  else s.add(key)
  put(convId, s)
}
export const reveal = (convId: string, keys: string[]) => put(convId, new Set([...(sets.get(convId) ?? []), ...keys]))
export const useFolds = (convId: string): ReadonlySet<string> =>
  useSyncExternalStore((f) => (subs.add(f), () => void subs.delete(f)), () => sets.get(convId) ?? EMPTY)

export function useNow(ms: number, on = true): number {
  const [now, set] = useState(Date.now)
  useEffect(() => {
    if (!on) return
    let id: ReturnType<typeof setInterval> | null = null
    const start = () => {
      if (id !== null || document.visibilityState !== 'visible') return
      set(Date.now())
      id = setInterval(() => set(Date.now()), ms)
    }
    const stop = () => {
      if (id === null) return
      clearInterval(id)
      id = null
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') start()
      else stop()
    }
    start()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [ms, on])
  return now
}

/** 3×3 static dot grid for working indicators (zero idle animation). */
export function DotWave({ className = '' }: { className?: string }) {
  return (
    <span className={`tl-dotgrid${className ? ` ${className}` : ''}`} aria-hidden="true">
      <i /><i /><i /><i /><i /><i /><i /><i /><i />
    </span>
  )
}

const ICONS: Record<string, (p: { size?: number }) => ReactNode> = { read: EyeIcon, search: SearchIcon, edit: PencilIcon,
  create: FilePlusIcon, command: TerminalIcon, web: GlobeIcon, agent: RobotIcon, mcp: PlugIcon, other: HammerIcon }
const FILE_VERBS = new Set(['read', 'edit', 'create'])
const verbOf = (t: ToolView) => (t.verb === 'mcp' ? 'other' : t.verb)
const isStep = (i: Item) => i.k === 'tool' || i.k === 'group' || i.k === 'question' || i.k === 'approval'

/** Mini proportional bar of tool kinds (read/search, edit/create, command, other) from real counts. */
function ActivityStrip({ counts }: { counts: Partial<Record<string, number>> }) {
  const read = (counts.read ?? 0) + (counts.search ?? 0)
  const edit = (counts.edit ?? 0) + (counts.create ?? 0)
  const cmd = counts.command ?? 0
  const other = (counts.web ?? 0) + (counts.agent ?? 0) + (counts.mcp ?? 0) + (counts.other ?? 0)
  const total = read + edit + cmd + other
  if (!total) return null
  return (
    <span className="tl-segbar" aria-hidden="true">
      {read > 0 && <i data-k="read" style={{ flexGrow: read }} />}
      {edit > 0 && <i data-k="edit" style={{ flexGrow: edit }} />}
      {cmd > 0 && <i data-k="command" style={{ flexGrow: cmd }} />}
      {other > 0 && <i data-k="other" style={{ flexGrow: other }} />}
    </span>
  )
}

function countsFromTools(tools: readonly ToolView[]): Partial<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const tl of tools) out[tl.verb] = (out[tl.verb] ?? 0) + 1
  return out
}

function CopySheetBtn({ text }: { text: string }) {
  const t = useT()
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="tl-sheet-copy"
      aria-label={t(copied ? 'common.copied' : 'common.copy')}
      title={t(copied ? 'common.copied' : 'common.copy')}
      data-copied={copied || undefined}
      onClick={() => {
        void copyText(text)
        setCopied(true)
        setTimeout(() => setCopied(false), 1500)
      }}
    >
      {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
    </button>
  )
}

type Ctx = { convId: string; agent: AgentView | null; cwd: string; renderAuthor?: (m: MessageView) => ReactNode }

/** The turn's items: text segments (Markdown), tool lines, groups and approval cards in order. */
export function ToolItems({ row, x, now }: { row: TurnRow; x: Ctx; now?: number }) {
  const first = row.items[0]
  if (((row.fold && !row.folded) || row.active) && first && isStep(first)) {
    let split = 0
    for (const item of row.items) {
      if (!isStep(item)) break
      split++
    }
    return (
      <>
        <div className="tl-steps">
          {row.items.slice(0, split).map((i) => <ItemView key={i.key} i={i} row={row} x={x} now={now} />)}
        </div>
        {row.items.slice(split).map((i) => <ItemView key={i.key} i={i} row={row} x={x} now={now} />)}
      </>
    )
  }
  return row.items.map((i) => <ItemView key={i.key} i={i} row={row} x={x} now={now} />)
}

function ItemView({ i, row, x, now }: { i: Item; row: TurnRow; x: Ctx; now?: number }) {
  const t = useT()
  const folds = useFolds(x.convId)
  const attention = useStore((app) => app.convs[x.convId]?.attention)
  const mode = useSetting('responseStreamingMode') as StreamingMode
  // A request still waiting is linked from its side only (attention.toolId); the tool learns its attentionId once decided.
  const ask = (tool: ToolView) => attention?.[tool.attentionId ?? '']
    ?? Object.values(attention ?? {}).find((a) => a.toolId === tool.id && a.turnId === tool.turnId) ?? null
  const line = (tool: ToolView) => <ToolLine key={tool.id} tool={tool} a={ask(tool)} end={row.sum?.endReason ?? null} x={x} now={now} />
  if (i.k === 'text') {
    const shown = streamedText(i.text, row.m?.status === 'streaming', mode)
    return shown ? <div className="tl-seg" data-find={row.m ? `n:${row.m.n}` : undefined}><Markdown text={shown} streaming={row.m?.status === 'streaming'} /></div> : null
  }
  if (i.k === 'tool') return line(i.tool)
  if (i.k === 'approval') return x.agent && <Approval attention={i.a} agent={x.agent} cwd={x.cwd} convId={x.convId} />
  if (i.k === 'steer') return (
    <div className="tl-steer" data-testid="msg-steer">
      {x.renderAuthor?.(i.m)}
      <div className="tl-bubble" data-find={`n:${i.m.n}`}>{guestMessage(i.m.text)?.text ?? i.m.text}</div>
      <p className="tl-sub">{t('tl.steerNative', { agent: x.agent?.name ?? '' })}</p>
    </div>
  )
  if (i.k === 'question') return <QuestionRow a={i.a} end={row.sum?.endReason ?? null} x={x} />
  const kids = i.tools.map((k) => `r:${k.id}`)
  const open = folds.has(i.key) || kids.some((k) => folds.has(k))
  const live = i.tools.some((k) => k.state === 'running')
  const GroupIcon = ICONS[(['edit', 'create', 'command', 'web', 'mcp', 'other', 'search'] as const).find((v) => i.tools.some((k) => k.verb === v)) ?? 'read']!
  return (
    <div className="tl-group">
      <button type="button" className="tl-tool tl-grouphead" data-testid="tool-row" data-live={live || undefined} aria-expanded={open}
        onClick={() => toggleFold(x.convId, i.key, kids)}>
        <span className="tl-icon tl-icontile" aria-hidden="true"><GroupIcon size={12} /></span>
        <span className="tl-verb" title={i.label}>{i.label}</span>
        {i.failed > 0 && <span className="tl-bad">{t('tool.groupFailed', { n: i.failed })}</span>}
        <span className="tl-chev" aria-hidden="true"><ChevronDownIcon size={14} /></span>
      </button>
      {open && <div className="tl-kids">{i.tools.map(line)}</div>}
    </div>
  )
}

function ToolLine({ tool, a, end, x, now }: { tool: ToolView; a: AttentionView | null; end: TurnEndReason | null; x: Ctx; now?: number }) {
  const t = useT()
  const { lang } = usePrefs()
  const [open, setOpen] = useState(tool.state === 'failed')
  useEffect(() => {
    if (tool.state === 'failed') setOpen(true)
  }, [tool.state]) // a failure opens by itself
  const wait = a?.state === 'pending' // the card below asks: the tool has not started
  const run = tool.state === 'running' && !wait
  const v = verbOf(tool)
  const Icon = ICONS[tool.verb] ?? HammerIcon
  const rawTarget = tool.target
  const target = rawTarget ? middleEllipsis(rawTarget, 48) : null
  const fileChip = !!target && FILE_VERBS.has(v)
  const took = tool.endedAt ? tool.endedAt - tool.startedAt : run && now ? Math.max(0, now - tool.startedAt) : 0
  const voided = tool.state === 'cut' && a?.state === 'cancelled' // its request was called off by Parar or Guiar: it never ran
  const label = wait ? 'tool.waiting' : tool.state === 'denied' || voided ? 'tool.notRun' : `tool.${run ? 'running' : 'done'}.${v}` as const
  const decided = a && !voided && tool.state !== 'denied' && a.state !== 'pending'
  // Its own restore point gives exact numbers; one shared with other tools (coalesced) does not, so the edit's own count stays.
  const cp = tool.cp
  const own = cp?.coalesced === 1
  const added = own ? cp.added : tool.added
  const removed = own ? cp.removed : tool.removed
  const diff = !!cp?.files && DIFFABLE.has(tool.verb)
  const counted = !!(added || removed) // a command that changed nothing shows no "+0 −0"
  return (
    <div className="tl-toolwrap" data-state={wait ? 'waiting' : tool.state} data-open={open || undefined}>
      <div className="tl-toolline">
        <button type="button" className="tl-tool" data-testid="tool-row" data-state={wait ? 'waiting' : tool.state} data-live={run || undefined} aria-expanded={open}
          onClick={() => setOpen(!open)}>
          <span className="tl-icon tl-icontile" aria-hidden="true"><Icon size={12} /></span>
          <span className="tl-verb">{t(label)}{v === 'other' && !wait && ` ${toolTitle(tool.name)}`}</span>
          {target && (fileChip ? (
            <span
              className="tl-filechip tl-filechip-link"
              role="button"
              tabIndex={0}
              data-testid="tool-file-chip"
              title={rawTarget ?? target}
              onClick={(e) => {
                e.stopPropagation()
                openChatTarget({ convId: x.convId, cwd: x.cwd, target: rawTarget ?? target })
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  e.stopPropagation()
                  openChatTarget({ convId: x.convId, cwd: x.cwd, target: rawTarget ?? target })
                }
              }}
              onContextMenu={(e) => openChatTargetMenu(e, { convId: x.convId, cwd: x.cwd, target: rawTarget ?? target })}
            >
              <span className={`tl-filechip-icon kind-${fileKind(rawTarget ?? target)}`} aria-hidden="true"><FileIcon size={12} /></span>
              <span className="tl-filechip-name" data-find={`tool:${tool.turnId}:${tool.id}`}>{target}</span>
            </span>
          ) : (
            <span className="tl-target" title={rawTarget ?? undefined} data-find={`tool:${tool.turnId}:${tool.id}`}>{target}</span>
          ))}
          {counted && added != null && <span className="tl-add">+{added}</span>}
          {counted && removed != null && <span className="tl-del">−{removed}</span>}
          {tool.state === 'failed' && <span className="tl-bad">{t('tool.failed')}</span>}
          {tool.state === 'cut' && !voided && <span className="tl-mute">{t('tool.cut')}</span>}
          {voided && <span className="tl-badge">{t(end === 'steered' ? 'tool.cancelSteer' : end === 'stopped' || end === 'killed' ? 'tool.cancelStop' : 'tool.cancelled')}</span>}
          {tool.state === 'denied' && <span className="tl-badge">{t(a?.state === 'expired' ? 'tool.expired' : 'tool.denied')}</span>}
          {tool.state === 'denied' && a?.note && <em className="tl-mute">— {a.note}</em>}
          {decided && <span className="tl-badge tl-decided">{a.decision === 'allow' && <CheckIcon size={12} />}
            {a.state === 'cancelled' ? t('tool.cancelled') : a.decision === 'allow' ? t('tool.approved', { time: hhmm(a.closedAt ?? a.expiresAt, lang) }) : t('tool.denied')}</span>}
          <span className="tl-step-end">
            {run ? <span className="tl-step-spin" aria-hidden="true" />
              : wait ? <span className="tl-step-wait" aria-hidden="true" />
              : tool.state === 'ok' ? <span className="tl-step-st tl-step-ok" aria-hidden="true"><CheckIcon size={12} /></span>
              : tool.state === 'failed' ? <span className="tl-step-st tl-step-fail" aria-hidden="true"><XIcon size={12} /></span>
              : tool.state === 'denied' ? <span className="tl-step-st tl-step-deny" aria-hidden="true"><BanIcon size={12} /></span>
              : null}
            {took > 0 && <span className="tl-dur">{toolDur(took, lang)}</span>}
            <span className="tl-chev tl-tool-chev" aria-hidden="true"><ChevronDownIcon size={13} /></span>
          </span>
        </button>
        {diff && (
          <button type="button" className="tl-act tl-seechanges" data-testid="tool-changes" aria-label={t('tl.viewChanges')} title={t('tl.viewChanges')}
            onClick={() => void showChanges(x.convId, tool.turnId, tool.id)}><FileDiffIcon size={16} /></button>
        )}
      </div>
      {open && <Detail tool={tool} convId={x.convId} cwd={x.cwd} />}
    </div>
  )
}

const DIFFABLE = new Set(['edit', 'create', 'command', 'agent'])
const answerText = (q: QuestionView, a: AnswerView | undefined, t: ReturnType<typeof useT>) => [a?.choices.map((c) => optionText(q, c, t)).join(', '), a?.text?.trim()].filter(Boolean).join(' · ')

/** A question the agent asked: waiting (the composer answers it), or "Fez 2 perguntas ›" opening what was asked and answered. */
function QuestionRow({ a, end, x }: { a: AttentionView; end: TurnEndReason | null; x: Ctx }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const qs = a.questions ?? []
  const waits = useWaitsOwner(useStore((s) => s.convs[x.convId]?.turns[a.turnId]?.agentId), askKind(a), a.level)
  // Without structured questions there is nothing for the composer to show: it stays a plain request card.
  if (!qs.length && a.state === 'pending') return x.agent && <Approval attention={a} agent={x.agent} cwd={x.cwd} convId={x.convId} />
  if (a.state === 'pending') return <p className="tl-ask" data-testid="question-row" data-wait><span className="tl-askdot" aria-hidden="true" />{t(waits ? 'tl.askOwner' : 'tl.askWaiting')}</p>
  const skipped = a.state === 'answered' && a.decision !== 'allow'
  const cancelled = t(end === 'steered' ? 'tl.askSteered' : end === 'stopped' || end === 'killed' ? 'tl.askStopped' : 'tool.cancelled')
  const none = a.state === 'expired' ? t('tool.expired') : a.state === 'cancelled' ? cancelled : skipped ? t('tl.skipped') : null
  const pairs = qs.length ? qs.map((q) => ({ id: q.id, q: q.text, a: answerText(q, a.answers?.find((x) => x.id === q.id), t) }))
    : [{ id: a.id, q: a.summary, a: '' }]
  return (
    <div className="tl-ask" data-testid="question-row">
      <button type="button" className="tl-tool tl-grouphead" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="tl-icon tl-icontile" aria-hidden="true"><CommentIcon size={12} /></span>
        <span className="tl-verb">{t('tl.asked', { n: pairs.length })}</span>
        {none && <span className="tl-badge">{none}</span>}
        <span className="tl-chev" aria-hidden="true"><ChevronDownIcon size={14} /></span>
      </button>
      {open && (
        <dl className="tl-pairs">
          {pairs.map((p) => (
            <div key={p.id}>
              <dt>{t('tl.q', { text: p.q })}</dt>
              <dd>{p.a && !skipped ? t('tl.a', { text: p.a }) : (none ?? t('tl.skipped'))}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  )
}

const NO_OUTPUT = /^\s*\(\w+ completed with no output\)\s*$/ // the CLI's own English placeholder: shown as ours

function formatJson(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return raw
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return raw
  }
}

/** Folded-open card for a tool call: shell block for commands, inline diff for edits, arguments + result with copy for the rest. */
function Detail({ tool, convId, cwd }: { tool: ToolView; convId: string; cwd?: string }) {
  const t = useT()
  const d = useStore((app) => app.convs[convId]?.details[`${tool.turnId}:${tool.id}`])
  useEffect(() => {
    if (d === undefined) void openTool(tool.turnId, tool.id)
  }, []) // once, on open
  const v = verbOf(tool)

  if (d === undefined || d === 'missing') {
    return (
      <div className="tl-sheet" data-testid="tool-detail">
        <div className="tl-sheethead">
          {v === 'command'
            ? <span className="tl-sheet-cmd">$ {tool.target ?? ''}</span>
            : <span className="tl-sheet-label">{t('tool.args')}</span>}
        </div>
        <div className="tl-out">{d === undefined ? t('tool.loadingOutput') : t('tool.outputMissing')}</div>
      </div>
    )
  }

  const det: ToolDetail = d
  const cleanOutput = det.output?.trim() && !NO_OUTPUT.test(det.output) ? det.output : null

  if (v === 'command') {
    return (
      <div className="tl-sheet" data-testid="tool-detail">
        <div className="tl-sheethead" data-testid="tool-args">
          <span className="tl-sheet-cmd">$ {tool.target}</span>
          <span className="tl-sheet-meta">
            {det.exitCode ? (
              <span className="tl-sheet-pill tl-sheet-pill-bad">{t('tool.exit', { code: det.exitCode })}</span>
            ) : tool.state === 'ok' ? (
              <span className="tl-sheet-pill tl-sheet-pill-ok"><CheckIcon size={11} /> {t('tool.ok')}</span>
            ) : null}
            {cleanOutput && <CopySheetBtn text={cleanOutput} />}
          </span>
        </div>
        <div className="tl-out" data-testid="tool-result">
          {det.outputCut && <div className="tl-mute tl-sheet-cut">{t('tool.outputCut')}</div>}
          {cleanOutput ?? t('tool.noOutput')}
        </div>
      </div>
    )
  }

  const lines = (v === 'edit' || v === 'create') ? diffLines(det) : []
  if (lines.length) {
    const addN = lines.filter(([s]) => s === '+').length
    const delN = lines.length - addN
    return (
      <div className="tl-sheet" data-testid="tool-detail">
        <div className="tl-sheet-sec" data-testid="tool-args">
          <div className="tl-sheethead">
            {tool.target ? (
              <button
                type="button"
                className="tl-sheet-cmd tl-sheet-file"
                title={tool.target}
                onClick={() => openChatTarget({ convId, cwd, target: tool.target! })}
                onContextMenu={(e) => openChatTargetMenu(e, { convId, cwd, target: tool.target! })}
              >
                {tool.target}
              </button>
            ) : (
              <span className="tl-sheet-cmd">{tool.name}</span>
            )}
            <span className="tl-sheet-meta">
              {addN > 0 && <span className="tl-add">+{addN}</span>}
              {delN > 0 && <span className="tl-del">−{delN}</span>}
              <CopySheetBtn text={lines.map(([s, l]) => `${s === '−' ? '-' : '+'} ${l}`).join('\n')} />
            </span>
          </div>
          <div className="tl-diff">
            {lines.slice(0, 40).map(([s, l], k) => (
              <div key={k} data-sign={s === '+' ? 'add' : 'del'}>
                <span className="tl-diff-sign" aria-hidden="true">{s}</span>
                <span>{l}</span>
              </div>
            ))}
            {lines.length > 40 && <div className="tl-mute">{t('tool.moreLines', { n: lines.length - 40 })}</div>}
          </div>
        </div>
        {cleanOutput && (
          <div className="tl-sheet-sec" data-testid="tool-result">
            <div className="tl-sheethead">
              <span className="tl-sheet-label">{t('tool.result')}</span>
              <span className="tl-sheet-meta">
                {tool.state === 'ok' && <span className="tl-sheet-pill tl-sheet-pill-ok"><CheckIcon size={11} /> {t('tool.ok')}</span>}
                <CopySheetBtn text={cleanOutput} />
              </span>
            </div>
            <div className="tl-out">
              {det.outputCut && <div className="tl-mute tl-sheet-cut">{t('tool.outputCut')}</div>}
              {cleanOutput}
            </div>
          </div>
        )}
      </div>
    )
  }

  const formattedInput = det.input?.trim() ? formatJson(det.input) : null
  const formattedOutput = cleanOutput ? formatJson(cleanOutput) : null
  const showResult = !!formattedOutput || det.output !== null || tool.state !== 'running'
  return (
    <div className="tl-sheet" data-testid="tool-detail">
      {formattedInput && (
        <div className="tl-sheet-sec" data-testid="tool-args">
          <div className="tl-sheethead">
            <span className="tl-sheet-label">{t('tool.args')}</span>
            <span className="tl-sheet-meta">
              <CopySheetBtn text={formattedInput} />
            </span>
          </div>
          <div className="tl-out">{formattedInput}</div>
        </div>
      )}
      {showResult && (
        <div className="tl-sheet-sec" data-testid="tool-result">
          <div className="tl-sheethead">
            <span className="tl-sheet-label">{t('tool.result')}</span>
            <span className="tl-sheet-meta">
              {det.exitCode ? (
                <span className="tl-sheet-pill tl-sheet-pill-bad">{t('tool.exit', { code: det.exitCode })}</span>
              ) : tool.state === 'ok' ? (
                <span className="tl-sheet-pill tl-sheet-pill-ok"><CheckIcon size={11} /> {t('tool.ok')}</span>
              ) : null}
              {formattedOutput && <CopySheetBtn text={formattedOutput} />}
            </span>
          </div>
          <div className="tl-out">
            {det.outputCut && <div className="tl-mute tl-sheet-cut">{t('tool.outputCut')}</div>}
            {formattedOutput ?? t('tool.noOutput')}
          </div>
        </div>
      )}
    </div>
  )
}

function diffLines(d: ToolDetail): [string, string][] {
  let i: unknown
  try {
    i = JSON.parse(d.input ?? '')
  } catch {
    return []
  }
  const split = (s: unknown) => (typeof s === 'string' && s ? s.split('\n') : [])
  return editPairs(i).flatMap((e) => [...split(e.was).map((l): [string, string] => ['−', l]), ...split(e.now).map((l): [string, string] => ['+', l])])
}

/** Folded: quiet one-line summary ("Trabalhou por 41 s · …"). Open: "✓ 4 passos · 41 s" (click folds again), plus a skeleton while it loads. */
export function FoldRow({ row, convId }: { row: TurnRow; convId: string }) {
  const t = useT()
  if (!row.fold) return null
  const toggle = () => toggleFold(convId, row.id)
  const partial = row.mark === 'partial'
  const strip = row.sum?.counts ? <ActivityStrip counts={row.sum.counts} /> : null
  if (row.folded)
    return (
      <div className="tl-foldline">
        <button type="button" className="tl-fold" data-testid="fold" data-partial={partial || undefined} aria-expanded={false} onClick={toggle}>
          {partial ? <><Partial /> · </> : (
            <span className="tl-fold-mark" data-mark={row.mark ?? undefined} aria-hidden="true">
              {row.mark === 'done' ? <CheckIcon size={12} /> : row.mark === 'restarted' ? <RotateCcwIcon size={12} />
                : row.mark === 'stopped' ? <StopIcon size={12} /> : <ListChecksIcon size={12} />}
            </span>
          )}
          <span className="tl-foldlabel">{row.fold}</span>
          {strip}
          <span className="tl-chev" aria-hidden="true"><ChevronDownIcon size={14} /></span>
        </button>
      </div>
    )
  return (
    <>
      <div className="tl-foldline">
        <button type="button" className="tl-fold tl-fold-open" data-testid="turn-header" data-partial={partial || undefined} aria-expanded onClick={toggle}>
          {partial ? <><Partial /> ·</> : (
            <span className="tl-fold-mark" data-mark={row.mark ?? undefined} aria-hidden="true">
              {row.mark === 'done' ? <CheckIcon size={12} /> : row.mark === 'restarted' ? <RotateCcwIcon size={12} />
                : row.mark === 'stopped' ? <StopIcon size={12} /> : <ListChecksIcon size={12} />}
            </span>
          )}
          <span className="tl-foldlabel">{row.header}</span>
          {strip}
          <span className="tl-chev" aria-hidden="true"><ChevronDownIcon size={14} /></span>
        </button>
      </div>
      {row.loading && <div className="tl-skel tl-skel-line" role="status" aria-label={t('tl.loadingSteps')} />}
    </>
  )
}

/** Compact summary card shown once per finished turn that changed files: count, +N/-N, file preview chips and "Ver mudanças". */
export function TurnSummaryCard({ row, convId, cwd = '' }: { row: TurnRow; convId: string; cwd?: string }) {
  const t = useT()
  if (row.active || row.files == null) return null
  const cp = row.sum?.cp
  const hasStats = !!cp && (cp.added > 0 || cp.removed > 0)
  const changed = row.sum?.changedFiles ?? []
  const deletedSet = new Set(row.sum?.deletedFiles ?? [])
  return (
    <div className="tl-summary" data-testid="turn-summary">
      <div className="tl-summary-top">
        <span className="tl-summary-icon" aria-hidden="true"><FileDiffIcon size={14} /></span>
        <span className="tl-summary-count">{t('tl.files', { n: row.files })}</span>
        {hasStats && (
          <span className="tl-summary-stats">
            {cp.added > 0 && <span className="tl-stat-pill tl-stat-add">+{cp.added}</span>}
            {cp.removed > 0 && <span className="tl-stat-pill tl-stat-del">−{cp.removed}</span>}
          </span>
        )}
        <button type="button" className="btn tl-summary-btn" data-testid="turn-files" onClick={() => void showChanges(convId, row.id)}>
          {t('tl.viewChanges')} <ChevronRightIcon size={12} />
        </button>
      </div>
      {changed.length > 0 && (
        <div className="tl-summary-files" aria-label={t('tl.changedFiles')}>
          {changed.slice(0, 4).map((f) => {
            const name = f.split(/[\\/]/).pop() ?? f
            const removed = deletedSet.has(f)
            return (
              <button
                key={f}
                type="button"
                className="tl-summary-file"
                data-removed={removed ? 'true' : undefined}
                title={f}
                onClick={() => (removed ? openChatTarget({ convId, cwd, target: f, turnId: row.id }) : openChanges(convId, { turnId: row.id, path: f }))}
              >
                <span className={`tl-filechip-icon kind-${fileKind(f)}`} aria-hidden="true"><FileIcon size={11} /></span>
                <span className="tl-summary-file-name">{name}</span>
                {removed && <span className="tl-summary-removed">{t('card.removed')}</span>}
              </button>
            )
          })}
          {changed.length > 4 && <span className="tl-summary-more">+{changed.length - 4}</span>}
        </div>
      )}
    </div>
  )
}

/** Thin per-turn time-split strip (working / tools / waiting for you), computed strictly from existing timestamps. */
export function TurnTimeSplit({ row, convId }: { row: TurnRow; convId: string }) {
  const t = useT()
  const { lang } = usePrefs()
  const tools = useStore((app) => app.convs[convId]?.tools[row.id])
  const attention = useStore((app) => app.convs[convId]?.attention)
  if (row.active || !row.sum) return null
  const split = computeTimeSplit(row.sum, tools ?? [], Object.values(attention ?? {}))
  if (!split || !split.detailed) return null
  if (!split.toolsMs && !split.waitingMs) return row.sum.state !== 'completed' ? null : <div className="tl-split-meta tl-answered" data-testid="turn-time-split">{t('split.answered', { time: toolDur(split.workingMs, lang) })}</div>
  const parts: { key: 'working' | 'tools' | 'waiting'; label: string; ms: number; pct: number }[] = [
    ...(split.workingMs > 0 ? [{ key: 'working' as const, label: t('split.working'), ms: split.workingMs, pct: split.workingPct }] : []),
    ...(split.toolsMs > 0 ? [{ key: 'tools' as const, label: t('split.tools'), ms: split.toolsMs, pct: split.toolsPct }] : []),
    ...(split.waitingMs > 0 ? [{ key: 'waiting' as const, label: t('split.waiting'), ms: split.waitingMs, pct: split.waitingPct }] : []),
  ]
  if (!parts.length) return null
  const summary = parts.map((p) => `${p.label} ${toolDur(p.ms, lang)}`).join(' · ')
  return (
    <div className="tl-split" data-testid="turn-time-split" title={`${t('split.label')}: ${summary}`} aria-label={`${t('split.label')}: ${summary}`}>
      <div className="tl-split-bar" aria-hidden="true">
        {parts.map((p) => (
          <span key={p.key} className="tl-split-seg" data-seg={p.key} style={{ flexGrow: p.ms }} />
        ))}
      </div>
      <div className="tl-split-meta">
        {parts.map((p) => (
          <span key={p.key} className="tl-split-item">
            <span className="tl-split-dot" data-seg={p.key} aria-hidden="true" />
            <span>{p.label}</span>
            <span className="tl-split-val">{toolDur(p.ms, lang)}</span>
          </span>
        ))}
      </div>
    </div>
  )
}

/** "Parte feita": some work ended ok, but the turn did not end well. */
function Partial() {
  return <span className="tl-partial" data-testid="turn-partial">{useT()('tl.partial')}</span>
}

const retrying = new Set<string>() // turns whose slow first reply the person asked to try again
const dismissed = new Set<string>() // turns whose loop notice the person closed

/** "Parece um laço…" over the turn: Parar, Guiar (to the composer) or close it. A notice only: it never stops anything. */
export function LoopNotice({ turn, tools, agent }: { turn: TurnView; tools: ToolView[]; agent: string }) {
  const t = useT()
  const { lang } = usePrefs()
  const [stopped, setStopped] = useState(false)
  const [, setShut] = useState(false)
  const loop = loopOf(tools)
  if (!loop || dismissed.has(turn.id)) return null
  const text = loop.kind === 'same' ? t('tl.loopSame', { agent, tool: loop.name, n: loop.n })
    : t('tl.loopCycle', { agent, tools: new Intl.ListFormat(lang, { type: 'conjunction' }).format(loop.names) })
  const halt = () => {
    setStopped(true)
    void stop(turn.id).then((r) => r === null && setStopped(false)) // no answer: let the person try again
  }
  return (
    <div className="tl-loop" data-testid="loop-notice" role="status">
      <AlertIcon size={14} />
      <span className="tl-looptext">{text}</span>
      <span className="tl-loopacts">
        {!stopped && <button type="button" className="tl-pillbtn" data-testid="loop-stop" onClick={halt}>{t('common.stop')}</button>}
        <button type="button" className="tl-pillbtn" data-testid="loop-steer" title={t('tl.loopSteerTitle', { agent })}
          onClick={() => document.querySelector<HTMLElement>('[data-testid="composer-input"]')?.focus()}>{t('tl.loopSteer')}</button>
        <button type="button" className="tl-act" data-testid="loop-dismiss" aria-label={t('tl.loopDismiss')} title={t('tl.loopDismiss')}
          onClick={() => (dismissed.add(turn.id), setShut(true))}><XIcon size={14} /></button>
      </span>
    </div>
  )
}

/** Single group header for an active turn: counts by kind ("3 comandos · 2 arquivos lidos"), ONE clock, and ONE Stop button. */
export function WorkingPill({ turn, startedAt, waiting: on, provider, tools, now }: { turn: TurnView; startedAt: number
  waiting: 'approval' | 'answer' | null; provider: string; tools: ToolView[]; now: number }) {
  const t = useT()
  const [stopped, setStopped] = useState(false)
  const [waited, setWaited] = useState(false)
  const stopping = stopped || turn.state === 'stopping'
  const halt = () => {
    if (stopping) return
    setStopped(true)
    void stop(turn.id).then((r) => r === null && setStopped(false)) // no answer: let the person try again
  }
  const waiting = !!on
  const waits = useWaitsOwner(turn.agentId, on === 'answer' ? 'question' : 'approval', turn.level)
  const you = t(waits ? 'tl.waitingOwner' : 'tl.waitingYou')
  const waitText = t(on !== 'answer' ? 'tl.waitingApproval' : waits ? 'tl.askOwner' : 'tl.askWaiting')
  const slow = turn.slow && !stopping && !waiting
  const since = turn.quietSince
  const quiet = since != null && turn.state === 'running' && !stopping && !waiting
  const quietText = quiet ? t('tl.quiet', { provider, n: Math.max(1, Math.floor((now - since) / 60_000)) }) : ''
  const quietSr = useMemo(() => quietText, [quiet, provider]) // announced once, as it appeared: not again every minute
  const counts = kindCounts(tools)
  const countsText = counts.map(([v, n]) => t(`tl.count.${v}` as Key, { n })).join(' · ')
  // Approval wait: the step row already says "Esperando aprovação", so the header shows counts by kind without repeating it.
  // Answer wait: a short "Esperando você" so the header is never just a bar and Parar.
  const heading = stopping ? t('tl.stopping')
    : quiet ? quietText
    : slow ? t('tl.waitingProvider', { provider })
    : on === 'approval' ? (countsText || waitText)
    : on === 'answer' ? (countsText ? `${you} · ${countsText}` : you)
    : (countsText || t('tl.working'))
  const showClock = !stopping && !(on === 'answer' && !countsText)
  return (
    <div className="tl-pill tl-turnhead" data-testid="working-pill" data-wait={waiting || undefined} data-quiet={quiet || undefined}>
      <DotWave />
      <span className="tl-sr" role="status">{stopping ? t('tl.stopping') : waiting ? waitText : quiet ? quietSr
        : slow ? t('tl.waitingProvider', { provider }) : (countsText || t('tl.working'))}</span>
      <span className="tl-pilltext" aria-hidden="true">
        <span className="tl-step">{heading}</span>
      </span>
      {tools.length > 0 && <ActivityStrip counts={countsFromTools(tools)} />}
      {showClock && <span className="tl-mono tl-turnclock" aria-hidden="true">{clock(now - startedAt)}</span>}
      {slow && !waited && <>
        <button type="button" className="tl-pillbtn" data-testid="slow-wait" onClick={() => setWaited(true)}>{t('tl.wait')}</button>
        <button type="button" className="tl-pillbtn" data-testid="slow-retry" onClick={() => (retrying.add(turn.id), halt())}>{t('common.retry')}</button>
      </>}
      {!stopping && (
        <button type="button" className="tl-pillbtn tl-stop" data-testid="stop" onClick={halt}>
          <StopIcon size={12} /> {t('common.stop')}
        </button>
      )}
    </div>
  )
}

/** After a slow-reply "Tentar de novo": once the turn ends having done nothing, send the same text again. */
export function useSlowRetry(row: TurnRow, resend: () => void): void {
  useEffect(() => {
    if (!row.active && retrying.delete(row.id) && !row.m?.text && !row.sum?.steps) resend()
  }, [row.active])
}

const ACTION: Record<string, 'providers' | 'retry' | 'compact' | null> = { limit: null, refused: null, too_many_files: 'compact', billing: 'providers',
  auth: 'providers', no_start: 'providers', model_missing: 'providers', context_overflow: 'compact' }

export function ChangeFolderLink({ projectId }: { projectId: string }) {
  const t = useT()
  return <a className="link-btn" href={`#/configuracoes/projetos/${encodeURIComponent(projectId)}`}>{t('sp.projects.changeFolder')}</a>
}

/** "Você parou aqui." or the failure line with at most one action. */
export function EndLine({ row, turn, provider, model, ownFolderOf, onRetry, onCompact }: { row: TurnRow; turn: TurnView | null; provider: string
  model: string; ownFolderOf?: string | null /* the project whose folder the chat works in */; onRetry?(): void; onCompact?(): void /* absent: a guest may not */ }) {
  const t = useT()
  const { lang } = usePrefs()
  const live = turn?.id === row.id ? turn : null
  const failure = row.sum?.failure ?? live?.failure ?? null
  if (row.active) return null
  if (row.restarted) return <p className="tl-end" data-testid="restarted">{t('tl.restarted')}</p>
  if (!failure) return row.stopped && !row.folded ? <p className="tl-end">{t('tl.stoppedHere')}</p> : null
  // A guest's AI runs on their machine: when it is off, say whose (engine/peer.ts puts the person's name in message).
  if (failure.code === 'peer_offline') {
    return (
      <p className="tl-end tl-failed" role="alert" data-testid="peer-offline-end">
        <AlertIcon size={14} /> <span>{t('share.peerOffline', { name: failure.message })}</span>
        <button type="button" className="link-btn" data-testid="retry" onClick={onRetry}>{t('common.retry')}</button>
      </p>
    )
  }
  if (failure.code === 'cwd_unavailable' || failure.code === 'copy_branch_gone' || failure.code === 'copy_not_back') {
    return (
      <p className="tl-end tl-failed" role="alert" data-testid="folder-gone-end">
        <AlertIcon size={14} /> <span>{failure.code !== 'cwd_unavailable' ? t(`error.${failure.code}`, { branch: failure.message }) : t(ownFolderOf ? 'error.project_folder_missing' : 'error.cwd_unavailable')}</span>
        {ownFolderOf && <ChangeFolderLink projectId={ownFolderOf} />}
        {onRetry && <button type="button" className="link-btn" data-testid="retry" onClick={onRetry}>{t('common.retry')}</button>}
      </p>
    )
  }
  const c = failure.class
  const text = t(`tl.fail.${c}`, { provider, model, time: failure.resetsAt ? hhmm(failure.resetsAt, lang) : '' })
  if (c === 'refused') return <p className="tl-end"><BanIcon size={14} /> {text}</p>
  const act = ACTION[c] === undefined ? 'retry' : ACTION[c]
  const partial = row.partial && !row.fold // a foldable one says it on its fold line
  return (
    <p className="tl-end tl-failed" role="alert" data-partial={partial || undefined}>
      {partial ? <><Partial /> ·</> : <AlertIcon size={14} />} <span>{text}</span>
      {act === 'providers' && <a className="link-btn" href="#/configuracoes/provedores">{t('band.seeProviders')}</a>}
      {act === 'compact' && onCompact && <button type="button" className="link-btn" onClick={onCompact}>{t('notice.compactPlain')}</button>}
      {act === 'retry' && onRetry && <button type="button" className="link-btn" data-testid="retry" onClick={onRetry}>{t('common.retry')}</button>}
    </p>
  )
}
