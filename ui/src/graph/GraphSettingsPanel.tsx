import { useRef, type ReactNode } from 'react'
import { groupColorAt, presetGroups, type GroupPreset } from '../../../shared/graph/groups.js'
import { GRAPH_RANGES, type GraphNode, type GraphSettings, type GraphStyle } from '../../../shared/graph/types.js'
import { useT } from '../i18n.js'
import { GripIcon, XIcon } from '../icons.js'
import { Switch } from '../Settings.js'

type Patch = (patch: Partial<GraphSettings>) => void
type Range = { min: number; max: number; step: number }

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <details className="graph-sec" open>
      <summary>{title}</summary>
      <div className="graph-sec-body">{children}</div>
    </details>
  )
}

function Toggle(p: { id: string; label: string; on: boolean; onChange(v: boolean): void }) {
  return (
    <div className="graph-row">
      <span>{p.label}</span>
      <Switch testid={`graph-${p.id}`} label={p.label} on={p.on} onChange={p.onChange} />
    </div>
  )
}

function Slider(p: { label: string; value: number; range: Range; onChange(v: number): void }) {
  return (
    <label className="graph-slider">
      <span className="graph-row">
        {p.label}
        <span className="graph-num">{Number(p.value.toFixed(3))}</span>
      </span>
      <input type="range" min={p.range.min} max={p.range.max} step={p.range.step} value={p.value} onChange={(e) => p.onChange(Number(e.target.value))} />
    </label>
  )
}

export function GraphSettingsPanel(p: { settings: GraphSettings; nodes: readonly GraphNode[]; onChange: Patch; onReset(): void }) {
  const t = useT()
  const { settings: s, onChange } = p
  const style: GraphStyle = s.style === 'classic' ? 'classic' : 'living'
  const dragFrom = useRef<number | null>(null)
  const setGroup = (i: number, patch: Partial<GraphSettings['colorGroups'][number]>) => onChange({ colorGroups: s.colorGroups.map((g, j) => (j === i ? { ...g, ...patch } : g)) })
  const move = (from: number, to: number) => {
    if (from === to) return
    const next = [...s.colorGroups]
    next.splice(to, 0, next.splice(from, 1)[0]!)
    onChange({ colorGroups: next })
  }
  const presets: [GroupPreset, string][] = [['folder', t('brain.graph.byFolder')], ['tag', t('brain.graph.byTag')]]
  const slider = (key: keyof typeof GRAPH_RANGES, label: string) => (
    <Slider label={label} value={s[key]} range={GRAPH_RANGES[key]} onChange={(v) => onChange({ [key]: v })} />
  )

  return (
    <div className="graph-panel" role="region" aria-label={t('brain.graph.settings')} data-testid="graph-settings">
      <div className="graph-panel-head">
        <span>{t('brain.graph.settings')}</span>
        <button type="button" className="graph-link" onClick={p.onReset}>{t('brain.graph.restore')}</button>
      </div>
      <Section title={t('brain.graph.filters')}>
        <input type="search" className="graph-field" placeholder={t('brain.graph.search')} aria-label={t('brain.graph.search')} value={s.search} onChange={(e) => onChange({ search: e.target.value })} />
        <Toggle id="orphans" label={t('brain.graph.orphans')} on={s.showOrphans} onChange={(showOrphans) => onChange({ showOrphans })} />
      </Section>
      <Section title={t('brain.graph.groups')}>
        {s.colorGroups.map((g, i) => (
          // groups are positional and have no id
          <div key={i} className="graph-group" draggable onDragStart={() => (dragFrom.current = i)} onDragOver={(e) => e.preventDefault()} onDrop={() => dragFrom.current !== null && move(dragFrom.current, i)}>
            <span className="graph-grip" aria-hidden><GripIcon size={12} /></span>
            <input className="graph-field" aria-label={t('brain.graph.groupQuery', { n: i + 1 })} value={g.query} onChange={(e) => setGroup(i, { query: e.target.value })} />
            <input type="color" className="graph-color" aria-label={t('brain.graph.groupColor', { n: i + 1 })} value={g.color} onChange={(e) => setGroup(i, { color: e.target.value })} />
            <button type="button" className="graph-x" aria-label={t('brain.graph.groupDelete', { n: i + 1 })} onClick={() => onChange({ colorGroups: s.colorGroups.filter((_, j) => j !== i) })}><XIcon size={12} /></button>
          </div>
        ))}
        <button type="button" className="btn" onClick={() => onChange({ colorGroups: [...s.colorGroups, { query: '', color: groupColorAt(s.colorGroups.length) }] })}>{t('brain.graph.newGroup')}</button>
        <div className="graph-chips">
          {presets.map(([preset, label]) => (
            <button key={preset} type="button" className="graph-chip" onClick={() => onChange({ colorGroups: presetGroups(preset, p.nodes) })}>{label}</button>
          ))}
        </div>
      </Section>
      <Section title={t('brain.graph.display')}>
        <div className="graph-row">
          <span>{t('brain.graph.style')}</span>
          <div className="seg graph-seg" role="group" aria-label={t('brain.graph.style')}>
            <button type="button" className="seg-opt" aria-pressed={style === 'classic'} data-testid="graph-style-classic" onClick={() => onChange({ style: 'classic' })}>{t('brain.graph.styleClassic')}</button>
            <button type="button" className="seg-opt" aria-pressed={style === 'living'} data-testid="graph-style-living" onClick={() => onChange({ style: 'living' })}>{t('brain.graph.styleLiving')}</button>
          </div>
        </div>
        <Toggle id="arrows" label={t('brain.graph.arrows')} on={s.showArrow} onChange={(showArrow) => onChange({ showArrow })} />
        {slider('textFadeMultiplier', t('brain.graph.textFade'))}
        {slider('nodeSizeMultiplier', t('brain.graph.nodeSize'))}
        {slider('lineSizeMultiplier', t('brain.graph.lineSize'))}
      </Section>
      <Section title={t('brain.graph.forces')}>
        {slider('centerStrength', t('brain.graph.center'))}
        {slider('repelStrength', t('brain.graph.repel'))}
        {slider('linkStrength', t('brain.graph.link'))}
        {slider('linkDistance', t('brain.graph.distance'))}
        {slider('groupPull', t('brain.graph.groupPull'))}
      </Section>
    </div>
  )
}
