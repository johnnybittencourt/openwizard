// The flow editor (#/rotinas/<id>): palette, a pan/zoom canvas of nodes joined by curves, the selected node's inspector and the
// run history. Edits save on their own (debounced); the canvas shows the selected run (the newest by default) node by node.
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent, type ReactNode } from 'react'
import { parseCron } from '../../shared/cron.js'
import type { Key } from '../../shared/i18n/index.js'
import { pickerModels } from '../../shared/modelPrefs.js'
import { disabledLoginOfStep, resolveFlowStep } from '../../shared/routineStep.js'
import { ACCOUNT_ENV, PROVIDERS, type AgentView, type FlowLayout, type FlowStep, type ProviderId, type RoutineView, type RunView, type StateView, type StepState } from '../../shared/views.js'
import { command } from './engine.js'
import { useT } from './i18n.js'
import { BackIcon, ChatIcon, CheckIcon, PlayIcon, PlusIcon, ProviderMark, RoutinesIcon, XIcon } from './icons.js'
import { Pop } from './App.js'
import { SelectMenu, type SelectOption } from './SelectMenu.js'
import { nextSlot, posOf, W } from './flowLayout.js'
import { Resizer } from './side.js'
import { checkText, describe, fromCron, ScheduleField, toCron, type Plan } from './Routines.js'
import { Switch } from './Settings.js'
import { errorKey, useTime } from './status.js'
import { PROVIDER_NAMES, runRoutine, shown, useEngineState } from './store.js'
import './flow.css'

const PORT_Y = 22
const NODE_H = 170 // a typical node's height, for framing only
type Draft = { name: string; plan: Plan; quiet: boolean; steps: FlowStep[]; layout: FlowLayout }
const draftOf = (r: RoutineView): Draft => ({ name: r.name, plan: fromCron(r.schedule), quiet: r.quiet, steps: r.steps ?? [], layout: r.layout ?? {} })
const newId = () => crypto.randomUUID().slice(0, 8)

export function FlowEditor({ routineId }: { routineId: string }) {
  const t = useT()
  const s = useEngineState()
  const r = s?.routines?.find((x) => x.id === routineId)
  if (!s) return <div className="body content-body" />
  if (!r) return <div className="body content-body"><div className="content"><p className="muted">{t('nav.gone')}</p><a className="btn" href="#/rotinas">{t('rt.title')}</a></div></div>
  return <Editor key={r.id} r={r} s={s} />
}

function Editor({ r, s }: { r: RoutineView; s: StateView }) {
  const t = useT()
  const time = useTime()
  const [d, setD] = useState<Draft>(() => draftOf(r))
  const [sel, setSel] = useState<string | null>(null) // the node being edited; none: the canvas takes the whole width
  const [runId, setRunId] = useState<string | null>(null) // null: follow the newest run
  const [save, setSave] = useState<'saved' | 'saving' | { err: string }>('saved')
  const conv = s.conversations.find((c) => c.id === r.conversationId)
  const agent = s.agents.find((a) => a.id === conv?.agentId)
  const run = (runId ? r.runs?.find((x) => x.id === runId) : r.runs?.[0]) ?? null

  // Autosave: 600 ms after the last edit; a refusal shows in the header and the draft stays as typed.
  const first = useRef(true)
  const unsaved = useRef<Draft | null>(null)
  const saving = useRef<Promise<boolean>>(Promise.resolve(true))
  const left = useRef(false)
  /** Saves what is not saved yet, after a save still on its way. False: refused, and the draft waits for the next try. */
  const flush = () => (saving.current = saving.current.then(async (before) => {
    const x = unsaved.current
    if (!x) return before
    unsaved.current = null
    const res = await command('routine.update', { routineId: r.id, name: x.name, schedule: toCron(x.plan), quiet: x.quiet, steps: x.steps, layout: x.layout })
    if (!res?.ok) unsaved.current ??= x
    if (left.current) shown(res)
    else if (unsaved.current === null || unsaved.current === x) setSave(res?.ok ? 'saved' : { err: res?.code ?? 'offline' })
    return !!res?.ok
  }))
  useEffect(() => {
    if (first.current) return void (first.current = false)
    if (!parseCron(toCron(d.plan))) return (unsaved.current = null), setSave({ err: 'bad_schedule' })
    unsaved.current = d
    setSave('saving')
    const id = setTimeout(flush, 600)
    return () => clearTimeout(id)
  }, [d])
  // Leaving within those 600 ms still saves.
  useEffect(() => {
    left.current = false
    return () => {
      left.current = true
      if (unsaved.current) void flush()
    }
  }, [])
  const runNow = async () => {
    if (!parseCron(toCron(d.plan))) return // the header says why: nothing runs with half an edit
    setRunId(null)
    if (await flush()) await runRoutine(r.id)
  }

  const put = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }))
  const putStep = (id: string, p: Partial<FlowStep>) => put({ steps: d.steps.map((x) => (x.id === id ? ({ ...x, ...p } as FlowStep) : x)) })
  /** A new step at the end of the flow, where its "+" was, opened for editing. An untouched flow stays on the zigzag. */
  const add = (kind: FlowStep['kind']) => {
    const step: FlowStep = kind === 'agent' ? { id: newId(), kind, prompt: t('flow.newAgent') }
      : kind === 'approval' ? { id: newId(), kind, question: t('flow.newApproval') } : { id: newId(), kind, title: t('flow.newNotify') }
    const layout = Object.keys(d.layout).length ? { ...d.layout, [step.id]: nextSlot(d.layout, ['trigger', ...d.steps.map((x) => x.id)]) } : d.layout
    put({ steps: [...d.steps, step], layout })
    setSel(step.id)
  }
  const remove = (id: string) => {
    const steps = d.steps.filter((x) => x.id !== id)
    if (!steps.some((x) => x.kind === 'agent')) return
    const { [id]: _, ...layout } = d.layout
    put({ steps, layout })
    setSel(null)
  }
  const move = (id: string, by: -1 | 1) => {
    const i = d.steps.findIndex((x) => x.id === id), j = i + by
    if (i < 0 || j < 0 || j >= d.steps.length) return
    const steps = [...d.steps]
    ;[steps[i], steps[j]] = [steps[j]!, steps[i]!]
    put({ steps })
  }

  return (
    <div className="flow" data-testid="flow-editor" data-editing={sel ? true : undefined}>
      <header className="flow-head">
        <a className="icon-btn" href="#/rotinas" aria-label={t('rt.title')} title={t('rt.title')}><BackIcon size={16} /></a>
        <input className="flow-name" data-testid="flow-name" value={d.name} aria-label={t('rt.name')} onChange={(e) => put({ name: e.target.value })} />
        <span className="flow-save" role="status" data-testid="flow-save">
          {save === 'saved' ? <><CheckIcon size={12} />{t('flow.saved')}</> : save === 'saving' ? t('flow.saving') : t(errorKey(save.err))}
        </span>
        <span className="rt-gap" />
        <Switch testid="flow-enabled" label={t('rt.enabled')} on={r.enabled} onChange={(v) => void command('routine.update', { routineId: r.id, enabled: v })} />
        <button className="btn primary rt-run" type="button" data-testid="flow-run" onClick={() => void runNow()}>
          <PlayIcon size={12} />{t('rt.runNow')}
        </button>
      </header>
      <Canvas d={d} run={run} sel={sel} onSel={setSel} onMove={(id, p) => put({ layout: { ...d.layout, [id]: p } })} r={r} s={s} routineAgent={agent} onAdd={add}
        waitingInChat={(conv?.pendingAttention ?? 0) > 0} />
      {sel && (
        <aside className="flow-inspector" aria-label={t('flow.inspector')} data-testid="flow-inspector">
          <Resizer cssVar="--flow-insp-w" grows="left" min={260} max={600} label={t('side.resize')} />
          <button type="button" className="icon-btn flow-close" aria-label={t('common.close')} title={t('common.close')} onClick={() => setSel(null)}><XIcon size={14} /></button>
          <Inspector d={d} sel={sel} put={put} putStep={putStep} remove={remove} move={move} s={s} routineAgent={agent}
            run={run} conversationId={r.conversationId} />
        </aside>
      )}
      <footer className="flow-runs" aria-label={t('flow.runs')}>
        <span className="flow-side-title">{t('flow.runs')}</span>
        {[...(r.runs ?? []).map((x) => ({ at: x.startedAt, chip: <RunChip key={x.id} x={x} on={run?.id === x.id} onPick={() => setRunId(x.id === r.runs?.[0]?.id ? null : x.id)} /> })),
          ...(r.check?.log ?? []).map((x) => ({ at: x.at, chip: (
            <span key={`check-${x.from}`} className="flow-run-chip" data-check="" data-state={x.state} title={x.text} data-testid="flow-check-chip">
              {x.state === 'failed' && <XIcon size={12} />}{time(x.at)} · {checkText(x, t)}
            </span>) }))].sort((a, b) => b.at - a.at).map((x) => x.chip)}
        {!r.runs?.length && !r.check?.log.length && <span className="muted">{t('flow.noRuns')}</span>}
      </footer>
    </div>
  )
}

const HandIcon = () => <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 13V6.5a1.5 1.5 0 0 1 3 0V12m0-6.5v-1a1.5 1.5 0 0 1 3 0V12m0-6a1.5 1.5 0 0 1 3 0v6m0-3a1.5 1.5 0 0 1 3 0v4.5a7 7 0 0 1-7 7h-1a6 6 0 0 1-5-2.7L4.6 14a1.5 1.5 0 0 1 2.4-1.8L8 13.5" /></svg>
const BellIcon = () => <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 16V11a6 6 0 1 1 12 0v5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0" /></svg>
const KIND_ICON: Record<FlowStep['kind'] | 'trigger', () => ReactNode> = {
  trigger: () => <RoutinesIcon size={13} />, agent: () => null, approval: () => <HandIcon />, notify: () => <BellIcon />,
}
type P = { x: number; y: number }
/** The curve between two nodes by where the next one sits: ahead (right side to left side), back on the row (left side to
 *  right side, the zigzag's return) or below (a "C" out on the right). Never across the nodes or off past them. */
function edge(a: P, b: P): string {
  const ya = a.y + PORT_Y, yb = b.y + PORT_Y
  if (b.x >= a.x + W / 2) {
    const x1 = a.x + W, x2 = b.x, c = Math.max(40, (x2 - x1) / 2)
    return `M${x1},${ya} C${x1 + c},${ya} ${x2 - c},${yb} ${x2},${yb}`
  }
  if (b.x + W <= a.x + W / 2) {
    const x1 = a.x, x2 = b.x + W, c = Math.max(40, (x1 - x2) / 2)
    return `M${x1},${ya} C${x1 - c},${ya} ${x2 + c},${yb} ${x2},${yb}`
  }
  const x1 = a.x + W, x2 = b.x + W, out = Math.max(x1, x2) + 48
  return `M${x1},${ya} C${out},${ya} ${out},${yb} ${x2},${yb}`
}
const STATE_KEY: Record<StepState, Key> = { pending: 'flow.st.pending', running: 'flow.st.running', done: 'flow.st.done', waiting: 'flow.st.waiting',
  approved: 'flow.st.approved', denied: 'flow.st.denied', failed: 'flow.st.failed', sent: 'flow.st.sent' }
const LIT: StepState[] = ['done', 'approved', 'sent']

/** Pan (drag the background), zoom (wheel), drag nodes. Positions are canvas units; the view is translate + scale. */
function Canvas({ d, run, sel, onSel, onMove, r, s, routineAgent, onAdd, waitingInChat }: { d: Draft; run: RunView | null
  sel: string | null; onSel(id: string | null): void; onMove(id: string, p: { x: number; y: number }): void; r: RoutineView; s: StateView
  routineAgent?: AgentView; onAdd(kind: FlowStep['kind']): void; waitingInChat: boolean }) {
  const t = useT()
  const time = useTime()
  const provider = routineAgent?.provider
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const drag = useRef<{ id: string | null; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null)
  const [live, setLive] = useState<{ id: string; x: number; y: number } | null>(null) // the node being dragged, before it is saved
  const box = useRef<HTMLDivElement>(null)
  const ids = ['trigger', ...d.steps.map((x) => x.id)]
  const layout = live ? { ...d.layout, [live.id]: { x: live.x, y: live.y } } : d.layout
  const at = (id: string, i: number) => posOf(layout, id, i)
  const lastId = ids.at(-1)!
  const addAt = nextSlot(layout, ids)
  // The whole flow in view (never above 100 %): on open and whenever a node is added or removed.
  const fit = () => {
    const el = box.current
    if (!el) return
    const ps = [...ids.map((id, i) => at(id, i)), addAt]
    const x0 = Math.min(...ps.map((p) => p.x)), y0 = Math.min(...ps.map((p) => p.y))
    const bw = Math.max(...ps.map((p) => p.x)) + W - x0, bh = Math.max(...ps.map((p) => p.y)) + NODE_H - y0
    const k = Math.max(0.4, Math.min(1, (el.clientWidth - 96) / bw, (el.clientHeight - 96) / bh))
    setView({ k, x: (el.clientWidth - bw * k) / 2 - x0 * k, y: (el.clientHeight - bh * k) / 2 - y0 * k })
  }
  useLayoutEffect(fit, [ids.length])
  const down = (e: RPointerEvent, id: string | null) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const p = id ? at(id, ids.indexOf(id)) : view
    drag.current = { id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false }
    try {
      ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    } catch { /* a synthetic pointer (tests, assistive tech): no capture, the drag still works inside the canvas */ }
  }
  const moveP = (e: RPointerEvent) => {
    const g = drag.current
    if (!g) return
    const dx = e.clientX - g.sx, dy = e.clientY - g.sy
    if (Math.abs(dx) + Math.abs(dy) > 3) g.moved = true
    if (g.id) setLive({ id: g.id, x: Math.round(g.ox + dx / view.k), y: Math.round(g.oy + dy / view.k) })
    else setView((v) => ({ ...v, x: g.ox + dx, y: g.oy + dy }))
  }
  const up = () => {
    const g = drag.current
    drag.current = null
    if (g?.id && g.moved && live) onMove(live.id, { x: live.x, y: live.y })
    else if (g?.id) onSel(g.id)
    else if (g && !g.moved) onSel(null) // a click on the empty sheet closes the editing panel
    setLive(null)
  }
  const wheel = (e: React.WheelEvent) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const k = Math.min(1.6, Math.max(0.4, view.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1)))
    const cx = e.clientX - rect.left, cy = e.clientY - rect.top
    setView((v) => ({ k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k }))
  }
  const stateOf = (i: number): StepState | undefined => (i === 0 ? (run ? 'done' : undefined) : run?.steps[i - 1]?.state)
  return (
    <div ref={box} className="flow-canvas" data-testid="flow-canvas" onPointerDown={(e) => down(e, null)} onPointerMove={moveP} onPointerUp={up} onWheel={wheel}
      style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${20 * view.k}px ${20 * view.k}px` }}>
      <div className="flow-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        <svg className="flow-edges" aria-hidden="true">
          {ids.slice(1).map((id, n) => {
            const st = stateOf(n)
            return <path key={id} d={edge(at(ids[n]!, n), at(id, n + 1))} data-lit={(st && LIT.includes(st)) || undefined} />
          })}
          <path d={edge(at(lastId, ids.length - 1), addAt)} data-faint />
        </svg>
        <div className="flow-add-card" style={{ left: addAt.x, top: addAt.y, width: W }} onPointerDown={(e) => e.stopPropagation()}>
          <Pop className="flow-add-btn" testid="flow-add" align="left" width={220} button={<><PlusIcon size={16} />{t('flow.addStep')}</>}>
            {(close) => (
              <div className="menu">
                {(['agent', 'approval', 'notify'] as const).map((k) => (
                  <button key={k} type="button" className="menu-item" data-testid={`flow-add-${k}`} onClick={() => (close(), onAdd(k))}>
                    {k === 'agent' ? provider && <ProviderMark provider={provider} size={14} /> : KIND_ICON[k]()}
                    <span className="flow-add-text"><span>{t(k === 'agent' ? 'rt.node.agent' : `flow.node.${k}`)}</span>
                      <span className="muted">{t(`flow.addDesc.${k}`)}</span></span>
                  </button>
                ))}
              </div>
            )}
          </Pop>
        </div>
        {ids.map((id, i) => {
          const p = at(id, i)
          const step = d.steps[i - 1]
          const kind = step?.kind ?? 'trigger'
          const st = stateOf(i)
          const rs = i ? run?.steps[i - 1] : undefined
          const resolved = step?.kind === 'agent' && routineAgent ? resolveFlowStep(step, routineAgent, s.agents) : null
          const stepProvider = resolved?.provider ?? provider
          const stepModel = resolved?.model?.split('/').pop() || (stepProvider && PROVIDER_NAMES[stepProvider])
          const stepLabel = resolved ? (step?.kind === 'agent' && step.provider && !step.agentId ? PROVIDER_NAMES[step.provider] : resolved.agentName) : routineAgent?.name
          const stepDisabled = resolved ? disabledLoginOfStep(resolved, s.providers, s.accounts ?? []) : null
          return (
            <div key={id} className="flow-node" data-kind={kind} data-state={i ? st : undefined} data-sel={sel === id || undefined} data-testid="flow-node"
              style={{ left: p.x, top: p.y, width: W }} onPointerDown={(e) => down(e, id)}>
              <div className="flow-node-head">
                <span className="flow-port in" aria-hidden="true" />
                {kind === 'agent' && stepProvider ? <ProviderMark provider={stepProvider} size={13} /> : KIND_ICON[kind]()}
                <span className="flow-node-kind">{t(kind === 'trigger' ? 'rt.node.trigger' : kind === 'agent' ? 'rt.node.agent' : `flow.node.${kind}` as Key)}</span>
                {i > 0 && st && st !== 'pending' && <span className="flow-chip" data-state={st}>{t(STATE_KEY[st])}</span>}
                {stepDisabled && (!st || st === 'pending') && resolved?.provider && <span className="flow-chip" data-state="failed" data-testid="flow-step-off">{t('flow.stepProviderOff', { provider: PROVIDER_NAMES[resolved.provider] })}</span>}
                <span className="flow-port out" aria-hidden="true" />
              </div>
              <div className="flow-node-body">
                {kind === 'trigger' && <>
                  <p className="flow-node-main">{describe(toCron(d.plan), t)}</p>
                  <p className="flow-node-sub">{r.enabled ? (r.nextAt ? t('rt.next', { time: time(r.nextAt) }) : t('rt.never')) : t('rt.paused')}</p>
                </>}
                {step?.kind === 'agent' && <>
                  <p className="flow-node-text">{step.prompt}</p>
                  <p className="flow-node-sub">{stepLabel}{stepModel && <span className="rt-node-model">{stepModel}</span>}</p>
                </>}
                {step?.kind === 'approval' && <p className="flow-node-text">{step.question}</p>}
                {step?.kind === 'notify' && <p className="flow-node-text">{step.title}</p>}
                {rs?.result && (step?.kind === 'agent' || step?.kind === 'notify') && <div className="flow-result"><span>{t('flow.result')}</span>{rs.result}</div>}
                {step?.kind === 'agent' && st === 'running' && waitingInChat && (
                  <a className="flow-ask" href={`#/c/${encodeURIComponent(r.conversationId)}`} onPointerDown={(e) => e.stopPropagation()}>{t('flow.askInChat')}</a>
                )}
                {step?.kind === 'approval' && st === 'waiting' && run && (
                  <div className="flow-decide" onPointerDown={(e) => e.stopPropagation()}>
                    <button className="btn primary" type="button" data-testid="flow-approve" onClick={() => void command('routine.decide', { runId: run.id, allow: true })}>{t('flow.approve')}</button>
                    <button className="btn" type="button" onClick={() => void command('routine.decide', { runId: run.id, allow: false })}>{t('flow.deny')}</button>
                  </div>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <div className="flow-zoom" onPointerDown={(e) => e.stopPropagation()}>
        <button type="button" className="icon-btn" aria-label={t('flow.zoomIn')} onClick={() => setView((v) => ({ ...v, k: Math.min(1.6, v.k * 1.2) }))}>+</button>
        <button type="button" className="icon-btn" aria-label={t('flow.zoomOut')} onClick={() => setView((v) => ({ ...v, k: Math.max(0.4, v.k / 1.2) }))}>−</button>
        <button type="button" className="icon-btn flow-fit" data-testid="flow-fit" aria-label={t('flow.fit')} title={t('flow.fit')} onClick={fit}>{t('flow.fitShort')}</button>
      </div>
    </div>
  )
}

const CLAUDE_FALLBACK_MODELS: readonly string[] = ['sonnet', 'opus', 'haiku']

function Inspector({ d, sel, put, putStep, remove, move, s, routineAgent, run, conversationId }: { d: Draft; sel: string; put(p: Partial<Draft>): void
  putStep(id: string, p: Partial<FlowStep>): void; remove(id: string): void; move(id: string, by: -1 | 1): void; s: StateView; routineAgent?: AgentView
  run: RunView | null; conversationId: string }) {
  const t = useT()
  const i = d.steps.findIndex((x) => x.id === sel)
  const step = d.steps[i]
  if (!step) return (
    <>
      <p className="flow-side-title">{t('rt.node.trigger')}</p>
      <ScheduleField plan={d.plan} put={(p) => put({ plan: { ...d.plan, ...p } })} />
      <label className="rt-check">
        <input type="checkbox" checked={d.quiet} onChange={(e) => put({ quiet: e.target.checked })} />
        <span><span>{t('rt.quiet')}</span><span className="muted">{t('rt.quietDesc')}</span></span>
      </label>
    </>
  )
  const onlyAgent = step.kind === 'agent' && d.steps.filter((x) => x.kind === 'agent').length === 1
  const rs = run?.steps[i]
  const resolved = step.kind === 'agent' && routineAgent ? resolveFlowStep(step, routineAgent, s.agents) : null
  const disabledLogin = resolved ? disabledLoginOfStep(resolved, s.providers, s.accounts ?? []) : null
  const activeAgents = s.agents.filter((a) => !a.archived)
  const agentOpts: SelectOption[] = routineAgent
    ? [
      { value: '', label: t('flow.stepDefaultAgent', { agent: routineAgent.provider ? `${routineAgent.name} · ${PROVIDER_NAMES[routineAgent.provider]}` : routineAgent.name }) },
      ...activeAgents.map((a) => ({
        value: a.id,
        label: a.provider ? `${a.name} · ${PROVIDER_NAMES[a.provider]}` : a.name,
      })),
    ]
    : []
  const providerOpts: SelectOption[] = resolved
    ? PROVIDERS.flatMap((pid) => {
      const ps = s.providers.find((x) => x.id === pid)
      if (!ps) return []
      if (ps.enabled === false && pid !== resolved.provider) return []
      return [{
        value: pid,
        label: ps.enabled === false ? `${PROVIDER_NAMES[pid]} (${t('flow.stepProviderOff', { provider: PROVIDER_NAMES[pid] })})` : PROVIDER_NAMES[pid],
      }]
    })
    : []
  const providerAccounts = resolved && resolved.provider && ACCOUNT_ENV[resolved.provider]
    ? (s.accounts ?? []).filter((a) => a.provider === resolved.provider && (a.enabled !== false || a.id === resolved.accountId))
    : []
  const accountOpts: SelectOption[] = [
    { value: '', label: t('flow.stepDefaultAccount') },
    ...providerAccounts.map((a) => ({ value: a.id, label: a.label })),
  ]
  const provStatus = resolved ? s.providers.find((x) => x.id === resolved.provider) : undefined
  const liveModels = pickerModels(provStatus?.models, provStatus?.modelPrefs)
  const modelSeen = new Set<string>([''])
  const modelOpts: SelectOption[] = [{ value: '', label: t('flow.stepDefaultModel') }]
  if (resolved) {
    const pushModel = (id: string, label?: string) => {
      const trimmed = id.trim()
      if (!trimmed || modelSeen.has(trimmed)) return
      modelSeen.add(trimmed)
      modelOpts.push({ value: trimmed, label: label || trimmed.split('/').pop() || trimmed })
    }
    if (liveModels && liveModels.length > 0) {
      for (const m of liveModels) pushModel(m.id, m.name)
    } else if (resolved.provider === 'claude') {
      for (const m of CLAUDE_FALLBACK_MODELS) pushModel(m)
    }
    if (resolved.model) pushModel(resolved.model)
  }
  const baseAgent = (step.kind === 'agent' && step.agentId ? activeAgents.find((a) => a.id === step.agentId) : undefined) ?? routineAgent
  return (
    <>
      <p className="flow-side-title">{t(step.kind === 'agent' ? 'rt.node.agent' : `flow.node.${step.kind}` as Key)}</p>
      {step.kind === 'agent' && <>
        <label className="field">
          <span className="label">{t('rt.prompt')}</span>
          <textarea data-testid="flow-prompt" rows={8} value={step.prompt} onChange={(e) => putStep(step.id, { prompt: e.target.value })} />
        </label>
        {resolved && (
          <div className="flow-step-ai">
            <div className="field">
              <span className="label">{t('flow.stepAgent')}</span>
              <SelectMenu
                testid="flow-step-agent"
                label={t('flow.stepAgent')}
                value={step.agentId ?? ''}
                options={agentOpts}
                onChange={(v) => {
                  if (!v) putStep(step.id, { agentId: undefined, provider: undefined, accountId: undefined, model: undefined })
                  else putStep(step.id, { agentId: v, provider: undefined, accountId: undefined, model: undefined })
                }}
              />
            </div>
            <div className="field">
              <span className="label">{t('flow.stepPickProvider')}</span>
              <SelectMenu
                testid="flow-step-provider"
                label={t('flow.stepPickProvider')}
                value={resolved.provider}
                options={providerOpts}
                onChange={(v) => {
                  const next = v as ProviderId
                  putStep(step.id, {
                    provider: baseAgent && next === baseAgent.provider ? undefined : next,
                    accountId: undefined,
                    model: undefined,
                  })
                }}
              />
            </div>
            {providerAccounts.length > 0 && (
              <div className="field">
                <span className="label">{t('flow.stepPickAccount')}</span>
                <SelectMenu
                  testid="flow-step-account"
                  label={t('flow.stepPickAccount')}
                  value={resolved.accountId ?? ''}
                  options={accountOpts}
                  onChange={(v) => putStep(step.id, { accountId: v ? v : null })}
                />
              </div>
            )}
            <div className="field">
              <span className="label">{t('flow.stepPickModel')}</span>
              <SelectMenu
                testid="flow-step-model"
                label={t('flow.stepPickModel')}
                value={resolved.model ?? ''}
                options={modelOpts}
                onChange={(v) => putStep(step.id, { model: v ? v : null })}
              />
            </div>
            {disabledLogin && resolved.provider && (
              <div className="flow-step-disabled" role="alert" data-testid="flow-step-disabled">
                <p>{t('flow.stepProviderDisabled', { provider: PROVIDER_NAMES[resolved.provider] })}</p>
                <div className="flow-step-disabled-actions">
                  <button
                    type="button"
                    className="btn primary"
                    data-testid="flow-step-enable"
                    onClick={() => void command('login.update', { login: disabledLogin, enabled: true })}
                  >
                    {t('flow.stepEnableProvider')}
                  </button>
                  {resolved.isOverride && (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => putStep(step.id, { agentId: undefined, provider: undefined, accountId: undefined, model: undefined })}
                    >
                      {t('flow.stepUseRoutineAgent')}
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
        {i > 0 && <p className="muted">{t('flow.fedPrev')}</p>}
      </>}
      {step.kind === 'approval' && (
        <label className="field">
          <span className="label">{t('flow.question')}</span>
          <input data-testid="flow-question" value={step.question} onChange={(e) => putStep(step.id, { question: e.target.value })} />
        </label>
      )}
      {step.kind === 'notify' && <>
        <label className="field">
          <span className="label">{t('flow.title')}</span>
          <input value={step.title} onChange={(e) => putStep(step.id, { title: e.target.value })} />
        </label>
        <p className="muted">{t('flow.notifyDesc')}</p>
      </>}
      {rs?.result && <div className="flow-result"><span>{t('flow.result')}</span>{rs.result}</div>}
      {rs && rs.state !== 'pending' && <a className="flow-details" href={`#/c/${encodeURIComponent(conversationId)}`}>{t('flow.details')}</a>}
      <div className="flow-step-actions">
        <button className="btn" type="button" disabled={i === 0} onClick={() => move(step.id, -1)}>{t('flow.earlier')}</button>
        <button className="btn" type="button" disabled={i === d.steps.length - 1} onClick={() => move(step.id, 1)}>{t('flow.later')}</button>
        <button className="btn danger" type="button" data-testid="flow-remove" disabled={onlyAgent} title={onlyAgent ? t('error.flow_needs_agent') : undefined}
          onClick={() => remove(step.id)}><XIcon size={12} />{t('common.delete')}</button>
      </div>
    </>
  )
}

function RunChip({ x, on, onPick }: { x: RunView; on: boolean; onPick(): void }) {
  const t = useT()
  const time = useTime()
  return (
    <button type="button" className="flow-run-chip" data-state={x.state} aria-pressed={on} onClick={onPick} data-testid="flow-run-chip">
      {x.state === 'done' ? <CheckIcon size={12} /> : x.state === 'failed' || x.state === 'stopped' ? <XIcon size={12} /> : <ChatIcon size={12} />}
      {time(x.startedAt)} · {t(`flow.run.${x.state}` as Key)}
    </button>
  )
}
