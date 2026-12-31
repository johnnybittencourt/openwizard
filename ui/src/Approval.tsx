// The approval card in the flow for pending requests (and questions that came without choices); ToolRows shows decided ones.
import { Fragment, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react'
import { askedServerTool } from '../../shared/agentTools.js'
import { BRAND } from '../../shared/brand.js'
import { grantFor } from '../../shared/chat/grants.js'
import { approvalKey, isTypingKey } from '../../shared/chat/keys.js'
import { isRisky, riskLevel } from '../../shared/chat/risky.js'
import { editStats, middleEllipsis, relative, toolInput, toolTitle, toolVerb } from '../../shared/chat/tools.js'
import type { AgentView, AttentionView, Level } from '../../shared/views.js'
import type { Key } from '../../shared/i18n/index.js'
import { webLink } from '../../shared/url.js'
import { useT } from './i18n.js'
import { BanIcon, CheckIcon, EyeIcon, GlobeIcon, HammerIcon, PencilIcon, RoutinesIcon, ShieldIcon, TerminalIcon } from './icons.js'
import { openChatTarget, openChatTargetMenu } from './openChatTarget.js'
import { grantText } from './grantText.js'
import { keysElsewhere, useWaitsOwner } from './Questions.js'
import { describe } from './Routines.js'
import { answer, useStore } from './store.js'

const HOLD = 800
const isEditable = (el: EventTarget | null): boolean => el instanceof HTMLElement && (el.isContentEditable || !!el.closest('input, textarea, select'))
let typedAt = -Infinity // the last key that was part of a text, anywhere in the window
addEventListener('keydown', (e) => { if (isTypingKey(e, isEditable(e.target))) typedAt = e.timeStamp }, true)

type Decision = { decision: 'allow' | 'deny'; note?: string; chat?: boolean }
type T = ReturnType<typeof useT>

/** The app's own tools and browser actions, said as what they do; {what} is what they act on. */
const DOES: Record<string, (i: Record<string, unknown>) => { title: Key; what?: unknown }> = {
  create_bot: (i) => ({ title: 'card.do.createBot', what: i.name }),
  create_routine: (i) => ({ title: 'card.do.createRoutine', what: i.name }), run_routine: (i) => ({ title: 'card.do.runRoutine', what: i.routine }),
  set_routine_enabled: (i) => ({ title: i.enabled === false ? 'card.do.pauseRoutine' : 'card.do.resumeRoutine', what: i.routine }),
  pass_work: (i) => ({ title: i.self ? 'card.do.passSelf' : 'card.do.passWork', what: i.agent }), bring_bot: (i) => ({ title: 'card.do.bringBot', what: i.agent }), delegate_task: (i) => ({ title: 'card.do.delegate', what: i.agent }), start_worker: () => ({ title: 'card.do.worker' }),
  task_cancel: () => ({ title: 'card.do.cancelTask' }), ask_chat: (i) => ({ title: 'card.do.askChat', what: i.chat }),
  send_to_chat: (i) => ({ title: 'card.do.sendChat', what: i.chat }), open_chat: (i) => ({ title: 'card.do.openChat', what: i.agent }),
  forget: () => ({ title: 'card.do.forget' }), notes_append: () => ({ title: 'card.do.notes' }),
  browser_click: (i) => (i.target ? { title: 'card.do.click', what: i.target } : { title: 'card.do.browser' }),
  browser_type: (i) => (i.target ? { title: 'card.do.type', what: i.target } : { title: 'card.do.fill' }),
  browser_fill: () => ({ title: 'card.do.fill' }), browser_select: (i) => (i.target ? { title: 'card.do.select', what: i.target } : { title: 'card.do.fill' }),
  browser_key: (i) => ({ title: 'card.do.key', what: i.target ? `${i.key}: ${i.target}` : i.key }), browser_upload: () => ({ title: 'card.do.upload' }),
}
const LABEL: Record<string, Key> = { name: 'card.f.name', title: 'card.f.title', schedule: 'card.f.when', prompt: 'card.f.ask', task: 'card.f.ask', access: 'card.f.access', stays: 'card.f.stays', connectors: 'card.f.connectors', people: 'card.f.people', message: 'card.f.message',
  text: 'card.f.text', query: 'card.f.query', steps: 'card.f.steps', instructions: 'card.f.does', role: 'card.f.role', skills: 'bots.skills', ai: 'card.f.ai', model: 'card.f.model', bot: 'card.f.bot', value: 'card.f.text', values: 'card.f.text', fields: 'card.f.text', files: 'card.fFile', path: 'card.fFile' }
/** Handles and switches between the program and the app: nothing the person could judge. */
const INTERNAL = new Set(['ref', 'tabid', 'taskid', 'wait', 'quiet', 'expectsite', 'agent', 'target', 'chat', 'routine', 'enabled', 'key', 'agentid'])

/** The input as short lines, label and value, instead of the program's own notation. */
function inputRows(input: unknown, own: boolean, t: T): [string, string][] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  const plain = (v: unknown): string => typeof v === 'string' ? v : Array.isArray(v) ? v.map(plain).join('\n')
    : v && typeof v === 'object' ? (own ? Object.entries(v).filter(([k]) => !/^(?:kind|ref)$/.test(k)).map(([, x]) => plain(x)).join(': ') : JSON.stringify(v)) : String(v)
  return Object.entries(input).flatMap(([k, v]): [string, string][] => {
    if (v == null || v === '' || (own && (INTERNAL.has(k.toLowerCase()) || typeof v === 'boolean'))) return []
    // "stays" may be a hotel connector's own word: ours is said only for our cards.
    const label = LABEL[k] && (own || k !== 'stays') ? t(LABEL[k]) : k.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase())
    return [[label, own && k === 'schedule' ? describe(String(v), t) : own && (k === 'access' || k === 'stays') ? t(`hdr.level.${v as Level}`) : plain(v)]]
  })
}

/** What the request would do, read from the redacted tool input. */
function effect(a: AttentionView, cwd: string, t: T) {
  const served = askedServerTool(a.detail)
  const tool = served?.tool ?? a.detail?.tool ?? '', input = served ? served.input : a.detail?.input
  if (tool === 'connector_ask' || tool === 'connector_link') { // the connector's own question, in its own words
    const i = (a.detail?.input ?? {}) as Record<string, unknown>
    return { kind: 'connector', server: String(i.serverName ?? ''), message: String(i.message ?? ''), link: tool === 'connector_link' ? webLink(i.url) ?? '' : null } as const
  }
  const own = served?.server === BRAND.id || (!served && (tool.startsWith('browser_') || tool === 'notes_append' || tool === 'pass_work' || tool === 'bring_bot'))
  const does = own ? DOES[tool]?.((input ?? {}) as Record<string, unknown>) : undefined
  if ((served || does) && tool !== 'browser_navigate') return { kind: 'tool', title: does?.title, what: does?.what == null ? '' : String(does.what),
    tool: served && !own ? toolTitle(`mcp__${served.server}__${tool}`) : toolTitle(tool).replace(/_/g, ' '), rows: inputRows(input, own, t) } as const
  const { cmd, url, why, dir, ...i } = toolInput(input)
  const verb = toolVerb(tool, cmd ? 'command' : 'other')
  const files = i.files.map((p) => relative(p, cwd))
  let host = ''
  try { host = url ? new URL(url).host : '' } catch {}
  if (cmd || verb === 'command') return { kind: 'command', cmd: cmd ?? a.summary, why, dir: dir ?? cwd } as const
  if (verb === 'edit' || verb === 'create') {
    const stats = files.length === 1 ? editStats(tool, input) : null
    return { kind: 'edit', files, stats: stats && stats.added + stats.removed > 0 ? stats : null } as const
  }
  if ((verb === 'read' || verb === 'search') && files.length) return { kind: 'read', files } as const
  if (host) return { kind: 'web', host } as const
  if (verb === 'web') return { kind: 'tool', title: 'card.do.search', what: '', tool, rows: inputRows(input, false, t) } as const
  const rows = inputRows(input, false, t)
  return { kind: 'tool', title: undefined, what: '', tool: tool || a.summary, rows: rows.length || !tool ? rows : [[t('card.fInput'), a.summary]] as [string, string][] } as const
}

/** A block cut at 6 lines with "Mostrar tudo". */
function Clamp({ text, mono }: { text: string; mono?: boolean }) {
  const t = useT()
  const [all, setAll] = useState(false)
  const long = text.split('\n').length > 6 || text.length > 480
  return (
    <>
      {mono ? <pre className={`ap-mono${long && !all ? ' ap-clamped' : ''}`}>{text}</pre> : <div className={`ap-text${long && !all ? ' ap-clamped' : ''}`}>{text}</div>}
      {long && <button type="button" className="ap-more" onClick={() => setAll(!all)}>{t(all ? 'common.showLess' : 'card.showAll')}</button>}
    </>
  )
}

function useCountdown(until: number, on: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!on) return
    let id: ReturnType<typeof setTimeout> | null = null
    const clear = () => {
      if (id !== null) {
        clearTimeout(id)
        id = null
      }
    }
    const schedule = () => {
      clear()
      if (document.visibilityState !== 'visible') return
      const cur = Date.now()
      setNow(cur)
      const rem = until - cur
      if (rem <= 0) return
      const delay = rem > 60_000 ? Math.min(30_000, rem - 60_000 + 50) : 1000
      id = setTimeout(schedule, delay)
    }
    const onVis = () => {
      if (document.visibilityState === 'visible') schedule()
      else clear()
    }
    schedule()
    document.addEventListener('visibilitychange', onVis)
    return () => {
      clear()
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [until, on])
  return Math.max(0, until - now)
}

/** `inTask`: shown in the chat that handed the task out, where the letters answer only with the focus in this card. */
export function Approval({ attention: a, agent, cwd, convId, inTask }: { attention: AttentionView; agent: AgentView; cwd: string; convId: string; inTask?: true }) {
  const t = useT()
  const id = useId()
  const card = useRef<HTMLDivElement>(null)
  const [refusing, setRefusing] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [answered, setAnswered] = useState<'allow' | 'deny' | 'chat' | null>(null)
  const [failed, setFailed] = useState<Decision | null>(null)
  const [holding, setHolding] = useState(false)
  const [armed, setArmed] = useState(false)
  const holdT = useRef(0), armT = useRef(0), held = useRef(false), inflight = useRef(false)
  const decided = answered === 'chat' ? 'allow' : answered ?? (a.state === 'answered' ? (a.decision ?? null) : null)
  const pending = a.state === 'pending' && !decided
  // A guest never gives permission for the owner's AI (the engine refuses it): the card says who it waits for, with nothing to press.
  const waits = useWaitsOwner(useStore((s) => (a.ownerOnly ? undefined : s.convs[convId]?.turns[a.turnId]?.agentId ?? (inTask && agent.id))), a.kind, a.level)
  const mine = pending && !waits
  const left = useCountdown(a.expiresAt, pending)
  const fx = effect(a, cwd, t)
  const risky = isRisky(a, cwd)
  const risk = riskLevel(a, cwd)
  const detailObj = a.detail && typeof a.detail === 'object' ? (a.detail as Record<string, unknown>) : null
  const isBrowserTool = typeof a.detail?.tool === 'string' && a.detail.tool.startsWith('browser_')
  const browserSite = isBrowserTool && typeof detailObj?.site === 'string' && detailObj.site ? detailObj.site : null
  const browserSensitive = isBrowserTool && typeof detailObj?.sensitive === 'string' && detailObj.sensitive ? detailObj.sensitive : null
  const canAllowSite = Boolean(isBrowserTool && browserSite && !browserSensitive)
  // "Allow in this chat" (ADR-058): only what the engine would accept, and never a guest's to give.
  const guest = useStore((s) => !!s.state?.caller?.guest)
  const grant = guest || risky || a.kind !== 'approval' ? null : grantFor(a, cwd)
  const covers = grant && grantText(grant, t, inTask && 'task')

  const [said, setSaid] = useState('') // announced, never focused: the next letter typed must not answer it
  useEffect(() => void (mine && setSaid(card.current?.querySelector('.ap-title')?.textContent ?? '')), [])
  useEffect(() => () => { clearTimeout(holdT.current); clearTimeout(armT.current) }, [])

  const decide = async (d: Decision) => {
    if (inflight.current) return // a ref, not state: a double click must not send twice
    inflight.current = true
    setBusy(true)
    setFailed(null)
    const r = await answer(a.id, d.decision, d.note, d.chat).catch(() => null)
    if (!r?.ok) { inflight.current = false; setFailed(d); setBusy(false) }
    else { setAnswered(d.chat ? 'chat' : d.decision); setBusy(false) }
  }
  const deny = () => decide({ decision: 'deny', ...(note.trim() && { note: note.trim() }) })

  const startHold = () => {
    held.current = false
    setHolding(true)
    clearTimeout(holdT.current)
    holdT.current = window.setTimeout(() => { held.current = true; setHolding(false); void decide({ decision: 'allow' }) }, HOLD)
  }
  const endHold = () => { clearTimeout(holdT.current); setHolding(false) }
  const riskyClick = () => { // assistive fallback: one click arms "Confirmar" for 5 s, the second approves
    if (held.current) return void (held.current = false)
    if (armed) return void decide({ decision: 'allow' })
    setArmed(true)
    clearTimeout(armT.current)
    armT.current = window.setTimeout(() => setArmed(false), 5000)
  }

  // Global shortcuts while the card is shown and no text field is focused: A to allow (hold when risky), C to allow in this chat, R to refuse.
  // A connector's link opens and is accepted only by a press on its own button: no letter and no Enter on the card does it.
  const link = fx.kind === 'connector' ? fx.link : null
  const openLink = () => {
    if (!link || inflight.current) return
    window.open(link, '_blank', 'noopener,noreferrer')
    void decide({ decision: 'allow' })
  }
  const keyState = useRef({ busy, refusing, risky, link, chat: !!grant, decide, startHold, endHold })
  keyState.current = { busy, refusing, risky, link, chat: !!grant, decide, startHold, endHold }
  useEffect(() => {
    if (!mine) return
    const onDown = (e: globalThis.KeyboardEvent) => {
      const cur = keyState.current
      if (e.defaultPrevented || keysElsewhere(card.current, inTask)) return
      const act = approvalKey(e, { ...cur, editable: isEditable(e.target), dialog: !!document.querySelector('dialog[open]'), sinceTyped: e.timeStamp - typedAt })
      if (!act || (cur.link !== null && act !== 'refuse')) return
      e.preventDefault()
      if (act === 'refuse') setRefusing(true)
      else if (act === 'hold') cur.startHold()
      else if (act !== 'ignore') void cur.decide({ decision: 'allow', ...(act === 'chat' && { chat: true }) })
    }
    const onUp = (e: globalThis.KeyboardEvent) => {
      if ((e.key === 'a' || e.key === 'A') && keyState.current.risky) keyState.current.endHold()
    }
    addEventListener('keydown', onDown)
    addEventListener('keyup', onUp)
    return () => {
      removeEventListener('keydown', onDown)
      removeEventListener('keyup', onUp)
    }
  }, [mine])

  // A question with choices is answered in the composer (the timeline shows its waiting line); leaving plan mode is answered by
  // the adapter itself. Neither is ever a card.
  if ((!pending && !decided) || (a.kind === 'question' && a.questions?.length) || /^exitplanmode$/i.test(a.detail?.tool ?? '')) return null

  const holdKeys = (e: KeyboardEvent, down: boolean) => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    e.preventDefault() // no native click: the keyboard must hold
    e.stopPropagation()
    if (!down) endHold()
    else if (!e.repeat) startHold()
  }
  const cardKeys = (e: KeyboardEvent) => {
    if (decided || waits) return
    if (e.key === 'Escape') { e.stopPropagation(); setRefusing(!refusing) }
    else if (e.key === 'Enter' && !e.repeat && e.target === e.currentTarget && !risky && !refusing && link === null) void decide({ decision: 'allow' })
  }

  const title = fx.kind === 'command' ? t('card.command', { agent: agent.name })
    : fx.kind === 'edit' ? t('card.edit', { agent: agent.name, n: Math.max(1, fx.files.length) })
    : fx.kind === 'read' ? t('card.readOutside', { agent: agent.name })
    : fx.kind === 'web' ? t('card.web', { agent: agent.name, host: fx.host })
    : fx.kind === 'connector' ? t(fx.link === null ? 'card.connAsk' : 'card.connLink', { server: fx.server })
    : fx.title ? t(fx.title, { agent: agent.name, what: fx.what })
    : t('card.other', { agent: agent.name, tool: fx.tool })
  const secs = Math.ceil(left / 1000)
  const KindIcon = fx.kind === 'command' ? TerminalIcon : fx.kind === 'edit' ? PencilIcon : fx.kind === 'read' ? EyeIcon : fx.kind === 'web' || link !== null ? GlobeIcon : HammerIcon
  const totalMs = Math.max(1, a.expiresAt - (a.closedAt ?? (a.expiresAt - 600_000)))
  const pct = Math.max(0, Math.min(100, (left / totalMs) * 100))

  return (
    <div ref={card} className="ap" role="group" aria-labelledby={`${id}-t`} tabIndex={-1} onKeyDown={cardKeys} data-testid="approval" data-state={decided ? 'decided' : 'pending'} data-risk={risk}>
      <div className="ap-head">
        <span className="ap-icon" aria-hidden="true"><KindIcon size={14} /></span>
        <span id={`${id}-t`} className="ap-title">{title}</span>
        <span className="card-sr" role="status">{said}</span>
        <span className="ap-risk" data-risk={risk} data-testid="approval-risk">
          <ShieldIcon size={11} />
          {t(`card.risk.${risk}`)}
        </span>
      </div>
      <dl className="ap-fields">
        {fx.kind === 'command' && <>
          <dt>{t('card.fCommand')}</dt>
          <dd><Clamp mono text={fx.cmd} /></dd>
          {fx.why && <><dt>{t('card.fWhy')}</dt><dd>{fx.why}</dd></>}
          {fx.dir && (
            <>
              <dt>{t('card.fFolder')}</dt>
              <dd className="ap-path" title={fx.dir}>
                <button
                  type="button"
                  className="ap-path-btn"
                  onClick={() => openChatTarget({ cwd, target: `${fx.dir.replace(/[\\/]+$/, '')}/` })}
                  onContextMenu={(e) => openChatTargetMenu(e, { cwd, target: `${fx.dir.replace(/[\\/]+$/, '')}/` })}
                >
                  {middleEllipsis(fx.dir, 56)}
                </button>
              </dd>
            </>
          )}
        </>}
        {(fx.kind === 'edit' || fx.kind === 'read') && fx.files.length > 0 && <>
          <dt>{t('card.fFile')}</dt>
          <dd>{fx.files.map((f) => (
            <div key={f} className="ap-path" title={f}>
              <button
                type="button"
                className="ap-path-btn ap-path-text"
                onClick={() => openChatTarget({ cwd, target: f })}
                onContextMenu={(e) => openChatTargetMenu(e, { cwd, target: f })}
              >
                {middleEllipsis(f, 52)}
              </button>
              {fx.kind === 'edit' && fx.stats && <> <span className="ap-add">+{fx.stats.added}</span> <span className="ap-del">−{fx.stats.removed}</span></>}
            </div>
          ))}</dd>
        </>}
        {fx.kind === 'connector' && <>
          {fx.message && <><dt>{t('card.f.message')}</dt><dd><Clamp text={fx.message} /></dd></>}
          {fx.link !== null && <><dt>{t('card.fLink')}</dt><dd className="ap-mono" data-testid="approval-url">{fx.link}</dd></>}
        </>}
        {fx.kind === 'tool' && fx.rows.map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd><Clamp text={value} /></dd></Fragment>)}
        {browserSite && <><dt>{t('card.fSite')}</dt><dd className="ap-mono ap-oneline">{browserSite}</dd></>}
        {browserSensitive && <><dt>{t('card.fSensitive')}</dt><dd>{t(`card.sensitive.${browserSensitive}` as never)}</dd></>}
      </dl>
      {link !== null && mine && <p className="ap-hint">{t('card.linkHint')}</p>}
      {pending && (
        <div className={`ap-meta${left < 60_000 ? ' ap-soon' : ''}`}>
          <div className="ap-meta-row">
            <RoutinesIcon size={12} />
            <span>{left > 3_600_000 ? t(waits ? 'card.owner' : 'card.you') : left < 60_000 ? t(waits ? 'card.ownerSec' : 'card.expiresSec', { n: secs }) : t(waits ? 'card.ownerMin' : 'card.expiresMin', { n: Math.ceil(left / 60_000) })}</span>
          </div>
          {left <= 3_600_000 && <div className="ap-timer-track" aria-hidden="true">
            <span className="ap-timer-fill" style={{ width: `${pct.toFixed(1)}%` }} />
          </div>}
        </div>
      )}
      {failed && (
        <div className="ap-fail" role="alert">
          {t('card.failed')}
          <button type="button" className="btn" onClick={() => void decide(failed)}>{t('common.retry')}</button>
        </div>
      )}
      {decided ? (
        <div className="ap-result" data-decision={decided} data-testid="approval-result">
          {decided === 'allow' ? <CheckIcon size={14} /> : <BanIcon size={14} />}
          <span>{t(answered === 'chat' || a.grant ? 'card.allowedChat' : decided === 'allow' ? 'card.allowed' : 'tool.denied')}</span>
        </div>
      ) : waits ? null : refusing ? (
        <div className="ap-refuse">
          <textarea className="ap-note" rows={1} autoFocus value={note} disabled={busy} data-testid="deny-note"
            placeholder={t('card.denyNote')} aria-label={t('card.denyNote')} onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void deny() } }} />
          <div className="ap-actions">
            <button type="button" className="btn" disabled={busy} onClick={() => setRefusing(false)}>{t('common.back')}</button>
            <button type="button" className="btn ap-primary" disabled={busy} onClick={() => void deny()} data-testid="deny">
              {busy ? t('card.waiting') : t('card.deny')}
            </button>
          </div>
        </div>
      ) : (
        <div className="ap-actions">
          <button type="button" className="btn ap-btn" disabled={busy} onClick={() => setRefusing(true)} data-testid="deny">
            <span>{t('card.deny')}</span>
            <kbd className="ap-kbd" aria-hidden="true">R</kbd>
          </button>
          {link !== null ? (
            <button type="button" className="btn ap-btn ap-primary" disabled={busy || !link} onClick={openLink} data-testid="approve-link">
              <span>{busy ? t('card.waiting') : t('card.openLink')}</span>
            </button>
          ) : risky ? (
            <button type="button" className="btn ap-btn ap-primary ap-hold" disabled={busy} data-testid="approve" data-holding={holding || undefined}
              aria-describedby={`${id}-h`} onPointerDown={(e) => e.button === 0 && startHold()} onPointerUp={endHold}
              onPointerLeave={endHold} onPointerCancel={endHold} onContextMenu={(e) => e.preventDefault()} onClick={riskyClick}
              onKeyDown={(e) => holdKeys(e, true)} onKeyUp={(e) => holdKeys(e, false)}>
              <span className="ap-fill" aria-hidden="true" />
              <span className="ap-label">
                <span>{busy ? t('card.waiting') : t(armed ? 'card.confirm' : 'card.hold')}</span>
                {!busy && <kbd className="ap-kbd ap-kbd-primary" aria-hidden="true">A</kbd>}
              </span>
            </button>
          ) : canAllowSite ? (
            <>
              <button type="button" className="btn ap-btn" disabled={busy} onClick={() => void decide({ decision: 'allow' })} data-testid="approve">
                <span>{busy ? t('card.waiting') : t('card.allowOnce')}</span>
                {!busy && <kbd className="ap-kbd" aria-hidden="true">A</kbd>}
              </button>
              <button type="button" className="btn ap-btn ap-primary" disabled={busy} onClick={() => void decide({ decision: 'allow', note: 'allow_site' })} data-testid="approve-site">
                <span>{busy ? t('card.waiting') : t('card.allowSite')}</span>
              </button>
            </>
          ) : (
            <>
              {covers && (
                <button type="button" className="btn ap-btn" disabled={busy} title={covers.hint} aria-describedby={`${id}-c`} onClick={() => void decide({ decision: 'allow', chat: true })} data-testid="approve-chat">
                  <span>{covers.button}</span>
                  <kbd className="ap-kbd" aria-hidden="true">C</kbd>
                  <span id={`${id}-c`} className="card-sr">{covers.hint}</span>
                </button>
              )}
              <button type="button" className="btn ap-btn ap-primary" disabled={busy} onClick={() => void decide({ decision: 'allow' })} data-testid="approve">
                <span>{busy ? t('card.waiting') : t(isBrowserTool ? 'card.allowOnce' : 'card.approve')}</span>
                {!busy && <kbd className="ap-kbd ap-kbd-primary" aria-hidden="true">A</kbd>}
              </button>
            </>
          )}
          {risky && <span id={`${id}-h`} className="card-sr">{t('card.riskyHint')}</span>}
        </div>
      )}
    </div>
  )
}
