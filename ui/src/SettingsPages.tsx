// The pages of Configurações that are lists of settings, drawn from shared/settingsDefs.ts, and the pages with their own content.
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { Key } from '../../shared/i18n/index.js'
import { chordFromEvent, chordOwner, chordParts, DEFAULT_CHORDS, formatChord, isFixedChord, isModifierKey, KEY_COMMANDS, KEY_CONTEXT, KEY_GROUP, KEY_GROUPS, resolveChords, type KeyCommand, type KeyGroup } from '../../shared/keybindings.js'
import { MAX_SNOOZE_PRESETS, parseModelSelection, parseSnoozePresets, SHOWN_DEFS, type SettingDef } from '../../shared/settings.js'
import { PROVIDERS } from '../../shared/views.js'
import { SECTIONS } from '../../shared/settingsDefs.js'
import { pickerModels } from '../../shared/modelPrefs.js'
import type { ConversationEntry, ProjectView, ProviderId } from '../../shared/views.js'
import { failed, setScope, useScope } from './store.js'
import { Pop, replaceHash } from './App.js'
import { name as providerName } from './status.js'
import notices from '../../legal/THIRD_PARTY_NOTICES.md?raw'
import { DeleteConvDialog } from './ConvActionMenu.js'
import { command, getJson, useEngineState } from './engine.js'
import { useT } from './i18n.js'
import { isMac } from './voice.js'
import { resolveTeam } from '../../shared/team.js'
import { listed } from '../../shared/threadState.js'
import { Choice, Row, Switch } from './Settings.js'
import { EmptyState } from './EmptyState.js'
import { openFolder, OpenFolderButton } from './OpenFolder.js'
import { SelectMenu } from './SelectMenu.js'
import { BackIcon, CheckIcon, ChevronRightIcon, GitBranchIcon, PlusIcon, ProviderMark, SearchIcon, XIcon } from './icons.js'
import { ServiceMark } from './SourceControl.js'
import { setExtra, setSetting, useChanged, useExtra, useSetting } from './settingsStore.js'
import { savePendingWhatsNew } from './WhatsNewDialog.js'

const k = (s: string) => s as Key

function Text({ def, area }: { def: SettingDef; area?: boolean }) {
  const t = useT()
  const value = String(useSetting(def.key))
  const [v, setV] = useState(value)
  const [bad, setBad] = useState<string | null>(null)
  useEffect(() => setV(value), [value]) // follows a change made elsewhere
  const off = def.desktop && !window.desktop
  const commit = () => {
    if (v === value) return
    if (def.key === 'snoozePresets' && !parseSnoozePresets(v)) return setBad(v)
    setBad(null)
    void setSetting(def.key, v)
  }
  const title = t(k(`sp.${def.key}.t`))
  const props = { value: v, disabled: off, spellCheck: false, 'aria-label': title, 'aria-invalid': bad !== null || undefined, 'data-testid': `set-${def.key}`,
    onChange: (e: { target: { value: string } }) => (setV(e.target.value), setBad(null)), onBlur: commit }
  return (
    <span className="set-field">
      {area ? <textarea className="set-area" rows={3} {...props} /> : <input className="set-text" {...props} onKeyDown={(e) => e.key === 'Enter' && commit()} />}
      {bad !== null && <span className="pop-error" role="alert">{t('sp.snooze.bad', { text: bad })}</span>}
    </span>
  )
}

function Num({ def }: { def: SettingDef }) {
  const t = useT()
  const value = Number(useSetting(def.key))
  const [v, setV] = useState(String(value))
  useEffect(() => setV(String(value)), [value]) // follows a change made elsewhere
  const off = def.desktop && !window.desktop
  const slider = def.unit === '%' || def.unit === 'ms'
  const commit = (raw: string) => {
    const n = Number(raw)
    if (raw.trim() && Number.isInteger(n) && n >= (def.min ?? 0) && n <= (def.max ?? n)) void setSetting(def.key, n)
    else setV(String(value))
  }
  const title = t(k(`sp.${def.key}.t`))
  // The value box (with its unit inside) first, then the slider of the settings one tunes by eye.
  return (
    <span className="set-num">
      <span className="set-num-box">
        <input type="number" className="set-text set-int" min={def.min} max={def.max} step={def.step} value={v} disabled={off} aria-label={title}
          data-testid={slider ? undefined : `set-${def.key}`} onChange={(e) => setV(e.target.value)} onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && commit(e.currentTarget.value)} />
        <span className="muted">{def.unit === 'd' ? t('sp.unit.d') : def.unit}</span>
      </span>
      {slider && <input type="range" min={def.min} max={def.max} step={def.step} value={v} disabled={off} aria-label={title} data-testid={`set-${def.key}`}
        onChange={(e) => setV(e.target.value)} onPointerUp={(e) => commit(e.currentTarget.value)} onKeyUp={(e) => commit(e.currentTarget.value)} onBlur={(e) => commit(e.currentTarget.value)} />}
    </span>
  )
}

function Control({ def }: { def: SettingDef }) {
  const t = useT()
  const value = useSetting(def.key)
  const off = def.desktop && !window.desktop
  const title = t(k(`sp.${def.key}.t`))
  if (def.kind === 'bool') return <Switch testid={`set-${def.key}`} label={title} on={value === true} onChange={(v) => void setSetting(def.key, v)} />
  if (def.kind === 'int') return <Num def={def} />
  if (def.kind === 'text' || def.kind === 'area') return <Text def={def} area={def.kind === 'area'} />
  // Every choice is a select, as in production (our SelectMenu, never the system one).
  const opts = (def.opts ?? []).map((o) => ({ value: o, label: t(k(`sp.${def.key}.o.${o || '_'}`)) }))
  return <SelectMenu testid={`set-${def.key}`} label={title} value={String(value)} options={opts} disabled={off} align="right" width={260}
    onChange={(v) => void setSetting(def.key, v)} />
}

function SettingRow({ def, control }: { def: SettingDef; control?: ReactNode }) {
  const t = useT()
  const changed = useChanged(def.key)
  const off = def.desktop && !window.desktop
  const desc = [t(k(`sp.${def.key}.d`)), off ? t('sp.desktopOnly') : ''].filter(Boolean).join(' ')
  return (
    <div className="row" data-testid={`row-${def.key}`} data-search-target={def.key}>
      <div className="row-text">
        <div className="row-title" title={def.bare ? desc : undefined}>{t(k(`sp.${def.key}.t`))}</div>
        {!def.bare && <div className="row-desc">{desc}</div>}
      </div>
      {changed && <button type="button" className="btn set-reset" data-testid={`reset-${def.key}`} onClick={() => void setSetting(def.key, undefined)}>{t('sp.reset')}</button>}
      {control ?? <Control def={def} />}
    </div>
  )
}

/** A closed fold with its name and what is inside (native details: no script, no motion): "Avançado" at the end of a tab, or
 *  rows at the end of a card (`inCard`). The search opens it on its own (revealSettingsTarget). */
export function Advanced({ name, what, inCard, testid, children }: { name?: string; what: string; inCard?: boolean; testid?: string; children: ReactNode }) {
  const t = useT()
  return (
    <details className={inCard ? 'set-fold' : 'set-adv'} data-testid={testid}>
      <summary className="set-fold-head">
        <ChevronRightIcon size={14} /><span className="set-fold-name">{name ?? t('sp.advanced')}</span><span className="set-fold-what">{what}</span>
      </summary>
      {inCard ? <div className="set-fold-body">{children}</div> : children}
    </details>
  )
}

/** The cards of a tab, in the order of SECTIONS, then its Avançado. `extra` adds rows that are not settings: under a section's
 *  id they come first in it, under a setting's key right after that setting. `controls` draws a setting's control its own way.
 *  `fold` puts some of a section's rows in a named fold at the end of its card. */
export function Sections({ page, extra = {}, controls = {}, fold = {} }: { page: string; extra?: Record<string, ReactNode>; controls?: Record<string, ReactNode>
  fold?: Record<string, { name: string; what: string; keys: readonly string[] }> }) {
  const t = useT()
  const defs = SHOWN_DEFS.filter((d) => d.page === page)
  const { main, more } = SECTIONS[page]!
  const section = (id: string) => {
    const f = fold[id]
    const row = (d: SettingDef) => <Fragment key={d.key}><ShownRow def={d} control={controls[d.key]} />{extra[d.key]}</Fragment>
    const rows = defs.filter((d) => d.section === id)
    return (
      <section key={id} data-section={id}>
        <h3 className="group-title">{t(k(`sp.sec.${id}`))}</h3>
        <div className="card">
          {extra[id]}
          {rows.filter((d) => !f?.keys.includes(d.key)).map(row)}
          {f && <Advanced inCard name={f.name} what={f.what} testid={`fold-${id}`}>{rows.filter((d) => f.keys.includes(d.key)).map(row)}</Advanced>}
        </div>
      </section>
    )
  }
  return (
    <>
      {main.map(section)}
      {more && <Advanced what={t(k(`sp.adv.${page}`))} testid={`adv-${page}`}>{more.map(section)}</Advanced>}
    </>
  )
}

function ShownRow({ def, control }: { def: SettingDef; control?: ReactNode }) {
  const gate = useSetting(def.show?.[0] ?? '')
  return def.show && gate !== def.show[1] ? null : <SettingRow def={def} control={control} />
}

// --- Modelo e limites -----------------------------------------------------------------------------------------------------------

type ModelOpt = { value: string; label: string }
/** The models a provider offers here: its default, then its list (one's own order and hidden ones applied), with the current
 *  one kept when it is not listed. Values are "provider:model" ("provider" alone: its default). */
function useModelOptions(): { providers: ProviderId[]; models(p: ProviderId, current?: string): ModelOpt[]; label(v: string): string } {
  const t = useT()
  const s = useEngineState()
  const found = PROVIDERS.filter((p) => s?.providers.some((x) => x.id === p && x.found && x.enabled !== false))
  const models = (p: ProviderId, current = ''): ModelOpt[] => {
    const ps = s?.providers.find((x) => x.id === p)
    const list = (pickerModels(ps?.models, ps?.modelPrefs) ?? []).map((m) => ({ value: `${p}:${m.id}`, label: m.name }))
    const cur = parseModelSelection(current)
    const kept = cur?.provider === p && cur.model && !list.some((m) => m.value === `${p}:${cur.model}`) ? [{ value: `${p}:${cur.model}`, label: cur.model }] : []
    return [{ value: p, label: t('sp.model.default') }, ...kept, ...list]
  }
  const label = (v: string) => {
    const sel = parseModelSelection(v)
    if (!sel) return t('sp.model.none')
    const m = sel.model ? models(sel.provider, v).find((o) => o.value === `${sel.provider}:${sel.model}`)?.label ?? sel.model : t('sp.model.default')
    return `${providerName(sel.provider)} · ${m}`
  }
  return { providers: found, models, label }
}

/** Modelo: the provider chip, then the model chip, as in production (empty: each agent's own model). */
export function DefaultModel() {
  const t = useT()
  const value = String(useSetting('defaultModelSelection'))
  const o = useModelOptions()
  const sel = parseModelSelection(value)
  const providers = [...new Set([...o.providers, ...(sel ? [sel.provider] : [])])]
  return (
    <span className="set-model" data-testid="set-defaultModelSelection">
      <SelectMenu<string> testid="set-model-provider" label={t('sp.model.provider')} value={sel?.provider ?? ''} align="right" width={220}
        options={[{ value: '', label: t('sp.model.auto') }, ...providers.map((p) => ({ value: p, label: providerName(p) }))]}
        onChange={(p) => void setSetting('defaultModelSelection', p || undefined)} />
      {sel && (
        <SelectMenu<string> testid="set-model-model" label={t('hdr.modelLabel')} value={sel.model ? `${sel.provider}:${sel.model}` : sel.provider} align="right" width={260}
          options={o.models(sel.provider, value)} onChange={(v) => void setSetting('defaultModelSelection', v)} />
      )}
    </span>
  )
}

/** Modelo de contingência: a button with the model (or Nenhum); its menu lists Nenhum and every provider's models. */
export function FallbackModel() {
  const t = useT()
  const value = String(useSetting('fallbackModelSelection'))
  const o = useModelOptions()
  const sel = parseModelSelection(value)
  const providers = [...new Set([...o.providers, ...(sel ? [sel.provider] : [])])]
  const current = sel ? (sel.model ? `${sel.provider}:${sel.model}` : sel.provider) : ''
  const item = (v: string, label: string, close: () => void, mark?: ReactNode) => (
    <button key={v || '_'} type="button" role="option" aria-selected={current === v} className="menu-item select-menu-opt"
      onClick={() => (void setSetting('fallbackModelSelection', v || undefined), close())}>
      {mark}<span className="select-menu-text">{label}</span>
      <span className="menu-check" aria-hidden="true">{current === v && <CheckIcon size={13} />}</span>
    </button>
  )
  return (
    <Pop className="btn set-fallback" testid="set-fallbackModelSelection" label={t('sp.fallbackModelSelection.t')} align="right" width={280}
      button={sel ? <><ProviderMark provider={sel.provider} size={13} />{o.label(value)}</> : t('sp.model.none')}>
      {(close) => (
        <div className="menu select-menu" role="listbox" aria-label={t('sp.fallbackModelSelection.t')}>
          {item('', t('sp.model.none'), close)}
          {providers.map((p) => (
            <div key={p} role="group" aria-label={providerName(p)}>
              <div className="menu-sep" />
              <p className="set-menu-group">{providerName(p)}</p>
              {o.models(p, value).map((m) => item(m.value, m.label, close, <ProviderMark provider={p} size={13} />))}
            </div>
          ))}
        </div>
      )}
    </Pop>
  )
}

const SNOOZE_DAY_KEYS = ['today', 'tomorrow', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const
/** Opções de adiamento as chips (production's look): each option removes with its ×; a new one is typed in the last chip. Stored as
 *  the same comma list as before, so the snooze menus read it unchanged. */
export function SnoozeChips() {
  const t = useT()
  const value = String(useSetting('snoozePresets'))
  const [draft, setDraft] = useState('')
  const [bad, setBad] = useState<string | null>(null)
  const parts = value.split(',').map((s) => s.trim()).filter(Boolean)
  const label = (part: string): string => {
    const p = parseSnoozePresets(part)?.[0]
    if (!p) return part
    if (p.kind === 'after') return p.minutes % 1440 === 0 ? t('sp.snooze.days', { n: p.minutes / 1440 }) : p.minutes % 60 === 0 ? t('sp.snooze.hours', { n: p.minutes / 60 }) : t('sp.snooze.minutes', { n: p.minutes })
    const day = SNOOZE_DAY_KEYS.find((d) => d === p.day)
    return `${day ? t(`sp.snooze.day.${day}`) : p.day} ${p.time}`
  }
  const save = (next: string[]) => void setSetting('snoozePresets', next.join(', '))
  const add = () => {
    const v = draft.trim()
    if (!v) return
    if (!parseSnoozePresets(v)?.length || parts.length >= MAX_SNOOZE_PRESETS) return setBad(v)
    setBad(null)
    setDraft('')
    save([...parts, v])
  }
  return (
    <div className="set-snooze" data-testid="set-snoozePresets">
      <ul className="set-snooze-list">
        {parts.map((part, i) => (
          <li key={`${part}-${i}`} className="set-snooze-chip" data-testid="snooze-chip">
            <span>{label(part)}</span>
            <button type="button" className="set-snooze-x" aria-label={t('sp.snooze.removeOf', { name: label(part) })} title={t('sp.snooze.removeOf', { name: label(part) })}
              onClick={() => save(parts.filter((_, j) => j !== i))}><XIcon size={12} /></button>
          </li>
        ))}
        {parts.length < MAX_SNOOZE_PRESETS && (
          <li className="set-snooze-chip set-snooze-new">
            <PlusIcon size={12} />
            <input value={draft} spellCheck={false} placeholder={t('sp.snooze.addPh')} aria-label={t('sp.snooze.add')} aria-invalid={bad !== null || undefined}
              data-testid="snooze-add" onChange={(e) => (setDraft(e.target.value), setBad(null))} onKeyDown={(e) => e.key === 'Enter' && (e.preventDefault(), add())} onBlur={add} />
          </li>
        )}
      </ul>
      {bad !== null && <span className="pop-error" role="alert">{t('sp.snooze.bad', { text: bad })}</span>}
    </div>
  )
}

// --- Git ------------------------------------------------------------------------------------------------

type HostState = 'missing' | 'no_login' | 'ok'
type Services = { github: HostState; gitlab: { state: HostState; hosts: { host: string; account: string | null }[] } }

/** The Git this engine runs (version; checkpoints, worktrees and PRs need it), then GitHub and GitLab with their
 *  sign-in state. Signing in stays in Conectores: each row links there instead of a second copy of the form. One look on open. */
export function VersionControl() {
  const t = useT()
  const [git, setGit] = useState<string | null | undefined>(undefined)
  const [svc, setSvc] = useState<Services | null>(null)
  useEffect(() => {
    let live = true
    void getJson<{ version: string | null }>('/api/git/version').then((r) => live && setGit(r.body?.version ?? null))
    void getJson<Services>('/api/pulls/services').then((r) => live && setSvc(r.body))
    return () => void (live = false)
  }, [])
  const state = (s: HostState, gitlab: boolean): string =>
    s === 'ok' ? t('conn.scm.connected') : t(s === 'missing' ? (gitlab ? 'conn.scm.glMissing' : 'conn.scm.ghMissing') : (gitlab ? 'conn.scm.glOff' : 'conn.scm.ghOff'))
  const glHosts = svc?.gitlab.hosts ?? []
  const host = (service: 'github' | 'gitlab', s: HostState | undefined, desc: string) => (
    <div className="row" data-testid={`vcs-${service}`} data-state={s}>
      <ServiceMark service={service} size={18} />
      <div className="row-text">
        <div className="row-title">{service === 'github' ? 'GitHub' : 'GitLab'}</div>
        <div className="row-desc">{s ? desc : t('common.loading')}</div>
      </div>
      {s === 'ok' && <span className="conn-connected-inline"><span className="conn-dot" aria-hidden="true" />{t('conn.scm.connected')}</span>}
      <a className="btn" href="#/configuracoes/conectores">{t(s && s !== 'ok' ? 'sp.vcs.connect' : 'sp.vcs.manage')}</a>
    </div>
  )
  return (
    <section data-section="vcs">
      <h3 className="group-title">{t('sp.sec.vcs')}</h3>
      <div className="card">
        <div className="row" data-testid="vcs-git">
          <GitBranchIcon size={18} />
          <div className="row-text">
            <div className="row-title">Git</div>
            <div className="row-desc">{git === undefined ? t('common.loading') : git ? t('sp.vcs.available', { version: git }) : t('sp.vcs.missing')}</div>
          </div>
          {git && <span className="conn-connected-inline"><span className="conn-dot" aria-hidden="true" />{t('sp.vcs.ready')}</span>}
        </div>
        {host('github', svc?.github, svc ? state(svc.github, false) : '')}
        {host('gitlab', svc?.gitlab.state, svc ? (glHosts.length ? glHosts.map((h) => h.account ? `${h.host} · ${t('conn.scm.connectedAs', { account: h.account })}` : h.host).join(', ') : state(svc.gitlab.state, true)) : '')}
      </div>
    </section>
  )
}

/** Antes e depois: both options in sight. */
export function DiffLayout() {
  const t = useT()
  return <Choice<string> testid="set-diffLayout" title={t('sp.diffLayout.t')} value={String(useSetting('diffLayout'))} options={['stacked', 'split']}
    label={(o) => t(k(`sp.diffLayout.o.${o}`))} onChange={(v) => void setSetting('diffLayout', v)} />
}

/** Cores das mudanças: each option with its two colours. */
export function DiffColors() {
  const t = useT()
  const pair = (a: string, b: string) => <span className="diff-pair" aria-hidden="true"><i style={{ background: a }} /><i style={{ background: b }} /></span>
  return <SelectMenu<string> testid="set-diffColorScheme" label={t('sp.diffColorScheme.t')} value={String(useSetting('diffColorScheme'))} align="right" width={260}
    onChange={(v) => void setSetting('diffColorScheme', v)}
    options={[{ value: 'red-green', label: t('sp.diffColorScheme.o.red-green'), mark: pair('#2ecc71', '#ff3b3b') },
      { value: 'blue-orange', label: t('sp.diffColorScheme.o.blue-orange'), mark: pair('#3b82f6', '#f59e0b') }]} />
}

// --- Atalhos -----------------------------------------------------------------------------------------------------------

export function Keybindings() {
  const t = useT()
  const chords = useExtra('keys', resolveChords)
  const [rec, setRec] = useState<KeyCommand | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const mac = isMac()
  const name = (c: KeyCommand) => t(k(`sp.key.${c}`))
  const groupTitle = (g: KeyGroup) => t(k(`sp.keys.group.${g}`))
  const ctxLabel = (c: KeyCommand) => t(k(`sp.keys.ctx.${KEY_CONTEXT[c]}`))
  const save = (next: Record<KeyCommand, string>) => setExtra('keys', next, resolveChords)
  useEffect(() => {
    if (!rec) return
    const on = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRec(null)
        setMsg(null)
        return
      }
      if (isModifierKey(e.key)) return
      const chord = chordFromEvent(e)
      if (!chord) {
        setMsg(t('sp.keys.needMod'))
        return
      }
      if (isFixedChord(chord)) {
        setMsg(t('sp.keys.fixed'))
        return
      }
      const owner = chordOwner(chords, chord, rec)
      if (owner) {
        setMsg(t('sp.keys.taken', { name: name(owner) }))
        return
      }
      save({ ...chords, [rec]: chord })
      setRec(null)
      setMsg(null)
    }
    addEventListener('keydown', on, true)
    return () => {
      removeEventListener('keydown', on, true)
    }
  }, [rec, chords])
  const needle = q.trim().toLowerCase()
  const matches = (c: KeyCommand) => {
    if (!needle) return true
    return (
      name(c).toLowerCase().includes(needle)
      || groupTitle(KEY_GROUP[c]).toLowerCase().includes(needle)
      || formatChord(chords[c], mac).toLowerCase().includes(needle)
      || chords[c].toLowerCase().includes(needle)
      || ctxLabel(c).toLowerCase().includes(needle)
    )
  }
  const groups = KEY_GROUPS.map((g) => ({
    id: g,
    title: groupTitle(g),
    commands: KEY_COMMANDS.filter((c) => KEY_GROUP[c] === g && matches(c)),
  })).filter((g) => g.commands.length > 0)
  const anyCustom = KEY_COMMANDS.some((c) => chords[c] !== DEFAULT_CHORDS[c])
  return (
    <div data-testid="set-keybindings">
      <p className="muted page-desc">{t('sp.keys.desc')}</p>
      <div className="set-keys-bar">
        <label className="set-keys-search">
          <SearchIcon size={14} />
          <input
            type="search"
            value={q}
            placeholder={t('sp.keys.search')}
            aria-label={t('sp.keys.search')}
            data-testid="keybindings-search"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q) {
                e.preventDefault()
                e.stopPropagation()
                setQ('')
              }
            }}
          />
          {q && (
            <button type="button" className="icon-btn set-keys-clear" aria-label={t('sp.keys.clearSearch')} onClick={() => setQ('')}>
              <XIcon size={12} />
            </button>
          )}
        </label>
        <button type="button" className="btn" disabled={!anyCustom} onClick={() => save({ ...DEFAULT_CHORDS })}>{t('sp.keys.resetAll')}</button>
      </div>
      {groups.length === 0 ? (
        <div className="card">
          <EmptyState compact icon={<SearchIcon size={16} />} title={t('sp.keys.noMatch')} variant="no-results" />
        </div>
      ) : (
        groups.map((g) => (
          <section key={g.id} data-section={`keys-${g.id}`} data-testid={`keys-group-${g.id}`}>
            <h3 className="group-title set-keys-group">
              <span>{g.title}</span>
              <span className="set-keys-count">{g.commands.length}</span>
            </h3>
            <div className="card">
              {g.commands.map((c) => {
                const custom = chords[c] !== DEFAULT_CHORDS[c]
                const parts = chordParts(chords[c], mac)
                return (
                  <div className="row" key={c} data-search-target={`key-${c}`}>
                    <div className="row-text">
                      <div className="row-title">
                        <span>{name(c)}</span>
                        {custom && <span className="set-chip set-key-custom">{t('sp.keys.custom')}</span>}
                      </div>
                      {rec === c && msg ? (
                        <div className="row-desc pop-error" role="alert">{msg}</div>
                      ) : KEY_CONTEXT[c] !== 'app' ? (
                        <div className="row-desc">{ctxLabel(c)}</div>
                      ) : null}
                    </div>
                    {custom && (
                      <button type="button" className="btn set-reset" onClick={() => save({ ...chords, [c]: DEFAULT_CHORDS[c] })}>
                        {t('sp.reset')}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`btn set-chord${rec === c ? ' rec' : ''}`}
                      data-testid={`key-${c}`}
                      aria-label={t('sp.keys.edit', { name: name(c) })}
                      onClick={() => {
                        setRec(rec === c ? null : c)
                        setMsg(null)
                      }}
                    >
                      {rec === c ? (
                        <span className="set-chord-rec">{t('sp.keys.press')}</span>
                      ) : (
                        <span className="set-kbd-group">
                          {parts.map((part, i) => (
                            <kbd key={`${part}-${i}`} className="set-kbd">{part}</kbd>
                          ))}
                        </span>
                      )}
                    </button>
                  </div>
                )
              })}
            </div>
          </section>
        ))
      )}
    </div>
  )
}

// --- Projetos ----------------------------------------------------------------------------------------------------------

type ProjectMeta = Record<string, { icon: string; actions: string }>
const parseMeta = (raw: unknown): ProjectMeta => {
  const o = typeof raw === 'object' && raw ? (raw as Record<string, unknown>) : {}
  return Object.fromEntries(Object.entries(o).flatMap(([id, v]) => {
    const m = typeof v === 'object' && v ? (v as Record<string, unknown>) : {}
    return [[id, { icon: typeof m.icon === 'string' ? m.icon.slice(0, 8) : '', actions: typeof m.actions === 'string' ? m.actions.slice(0, 4_000) : '' }]]
  }))
}

function Copy({ text, label }: { text: string; label: string }) {
  const t = useT()
  const [done, setDone] = useState(false)
  return <button type="button" className="btn" aria-live="polite" onClick={() => void navigator.clipboard.writeText(text).then(() => (setDone(true), setTimeout(() => setDone(false), 1500)), () => {})}>{done ? t('common.copied') : label}</button>
}

async function listProject(projectId: string, on: boolean): Promise<boolean> {
  const r = await command('project.update', { projectId, archived: !on })
  if (!r?.ok) failed(r)
  return !!r?.ok
}

/** Projetos, as in production: one row per project (icon, name, folder, chevron); a row opens that project's page with its
 *  overview and what can be set per project. The personal default team stays on the list, above the projects. */
export function Projects({ initialProjectId }: { initialProjectId?: string } = {}) {
  const t = useT()
  const s = useEngineState()
  const meta = useExtra('projects', parseMeta)
  const projects = (s?.projects ?? []).filter((p) => !p.archived)
  const removed = (s?.projects ?? []).filter((p) => p.archived)
  const shown = projects.find((p) => p.id === initialProjectId) // the address says which one is open
  if (shown) {
    return (
      <ProjectPage
        project={shown}
        meta={meta}
        onBack={() => replaceHash('#/configuracoes/projetos')}
      />
    )
  }
  return (
    <div data-testid="set-projects">
      <p className="muted page-desc">{t('sp.projects.desc')}</p>
      <div className="card set-proj-list" data-testid="set-project-list">
        {!projects.length && <div className="row"><p className="row-text muted">{t('sp.projects.empty')}</p><OpenFolderButton /></div>}
        {projects.map((p) => (
          <button key={p.id} type="button" className="row set-proj-row" data-testid="set-project" onClick={() => replaceHash(`#/configuracoes/projetos/${encodeURIComponent(p.id)}`)}>
            <span className="set-proj-icon" aria-hidden="true">{meta[p.id]?.icon || p.name.slice(0, 2).toUpperCase()}</span>
            <span className="row-text">
              <span className="row-title">{p.name}</span>
              <span className="row-desc set-proj-folder" title={p.folder}>{p.folder}</span>
            </span>
            <ChevronRightIcon size={16} />
          </button>
        ))}
      </div>
      {removed.length > 0 && <>
        <h3 className="group-title">{t('sp.projects.removed')}</h3>
        <div className="card" data-testid="set-projects-removed">
          {removed.map((p) => (
            <Row key={p.id} title={p.name} desc={p.folder}><button type="button" className="btn" onClick={() => void listProject(p.id, true)}>{t('sp.projects.putBack')}</button></Row>
          ))}
        </div>
      </>}
      <h3 className="group-title">{t('sp.team.personalGroup')}</h3>
      <div className="card" data-testid="personal-team-card">
        <div className="row" data-testid="personal-team">
          <div className="row-text">
            <div className="row-title">{t('sp.team.personalTitle')}</div>
            <div className="row-desc">
              {t('sp.team.personalDesc')} · {t('sp.team.memberCount', { n: s?.personalTeam?.members.length ?? 0 })}
            </div>
          </div>
          <a className="btn" href="#/equipe" data-testid="edit-personal-team">{t('sp.team.editInPage')}</a>
        </div>
      </div>
    </div>
  )
}

/** One project: Visão geral (folder, conversations, open them), then its icon, actions and team. */
function ProjectPage({ project: p, meta, onBack }: { project: ProjectView; meta: ProjectMeta; onBack(): void }) {
  const t = useT()
  const s = useEngineState()
  const edit = (patch: Partial<ProjectMeta[string]>) => setExtra('projects', { ...meta, [p.id]: { icon: '', actions: '', ...meta[p.id], ...patch } }, parseMeta)
  const n = listed(s?.conversations.filter((c) => c.projectId === p.id && !c.deleted && !c.archived) ?? []).length
  const resolved = resolveTeam(p.team ?? null, s?.personalTeam ?? null)
  const scope = useScope()
  const remove = async () => {
    if (!(await listProject(p.id, false))) return
    if (scope === p.id) setScope(null)
    onBack()
  }
  return (
    <div data-testid="set-projects">
      <div className="set-proj-head">
        <button type="button" className="btn set-sec-btn" data-testid="set-project-back" onClick={onBack}><BackIcon size={13} />{t('sp.page.projetos')}</button>
      </div>
      <div className="card" data-testid="set-project-page">
        <div className="row set-proj-title">
          <span className="set-proj-icon" aria-hidden="true">{meta[p.id]?.icon || p.name.slice(0, 2).toUpperCase()}</span>
          <div className="row-text"><div className="row-title">{p.name}</div><div className="row-desc">{t('sp.projects.convs', { n })}</div></div>
        </div>
      </div>
      <h3 className="group-title">{t('sp.projects.overview')}</h3>
      <div className="card">
        <Row title={t('sp.projects.folder')} desc={p.folder}>
          <span className="row-actions">
            <Copy text={p.folder} label={t('sp.projects.copy')} />
            <button type="button" className="btn" data-testid="set-project-folder" onClick={() => void openFolder(p.id)}>{t('sp.projects.changeFolder')}</button>
          </span>
        </Row>
        <Row title={t('sp.projects.chats')} desc={t('sp.projects.convs', { n })}>
          <a className="btn" href="#/" onClick={() => setScope(p.id)} data-testid="set-project-open">{t('sp.projects.openChats')}</a>
        </Row>
      </div>
      <h3 className="group-title">{t('sp.projects.settings')}</h3>
      <div className="card">
        <div className="row">
          <div className="row-text"><div className="row-title">{t('sp.projects.icon')}</div><div className="row-desc">{t('sp.projects.iconHint')}</div></div>
          <input className="set-text set-int" maxLength={8} defaultValue={meta[p.id]?.icon ?? ''} aria-label={t('sp.projects.icon')} onBlur={(e) => edit({ icon: e.target.value.trim() })} />
        </div>
        <div className="row">
          <div className="row-text"><div className="row-title">{t('sp.projects.actions')}</div><div className="row-desc">{t('sp.projects.actionsHint')}</div></div>
          <textarea className="set-area" rows={3} spellCheck={false} defaultValue={meta[p.id]?.actions ?? ''} aria-label={t('sp.projects.actions')} onBlur={(e) => edit({ actions: e.target.value })} />
        </div>
        <div className="row" data-testid="project-team">
          <div className="row-text">
            <div className="row-title">
              {t('sp.team.projectTitle')}{' '}
              <span className="set-chip" data-testid="team-status" data-inherited={resolved.inherited || undefined}>
                {resolved.inherited ? t('sp.team.inherited') : t('sp.team.custom')}
              </span>
            </div>
            <div className="row-desc">
              {t('sp.team.projectDesc')} · {t('sp.team.memberCount', { n: resolved.team.members.length })}
            </div>
          </div>
          <a className="btn" href={`#/equipe/${encodeURIComponent(p.id)}`} data-testid="edit-project-team">
            {t('sp.team.editInPage')}
          </a>
        </div>
        <Row title={t('sp.projects.remove')} desc={t('sp.projects.removeHint')}>
          <button type="button" className="btn" data-testid="set-project-remove" onClick={() => void remove()}>{t('sp.projects.remove')}</button>
        </Row>
      </div>
    </div>
  )
}

// --- Arquivadas --------------------------------------------------------------------------------------------------------

export function Archived() {
  const t = useT()
  const s = useEngineState()
  const askDelete = useSetting('confirmThreadDelete') === true
  const [asking, setAsking] = useState<ConversationEntry | null>(null)
  const archived = s?.conversations.filter((c) => c.archived && !c.deleted) ?? []
  const remove = (c: ConversationEntry) => command('conversation.delete', { conversationId: c.id })
  return (
    <div data-testid="set-archived">
      <p className="muted page-desc">{t('archived.desc')}</p>
      <div className="card" data-testid="archived-list">
        {archived.length === 0 && <p className="muted">{t('archived.empty')}</p>}
        {archived.map((c) => (
          <Row key={c.id} title={c.title || c.id} desc={[s?.projects.find((p) => p.id === c.projectId)?.name, c.lastMessageAt ? new Date(c.lastMessageAt).toLocaleDateString() : null].filter(Boolean).join(' · ')}>
            <span className="row-actions">
              <button type="button" className="btn" onClick={() => void command('conversation.archive', { conversationId: c.id, archived: false })}>{t('archived.restore')}</button>
              <button type="button" className="btn" onClick={() => (askDelete ? setAsking(c) : void remove(c))}>{t('archived.delete')}</button>
            </span>
          </Row>
        ))}
      </div>
      {asking && <DeleteConvDialog entry={asking} routines={s?.routines ?? []} onClose={() => setAsking(null)} onConfirm={async () => (await remove(asking), setAsking(null))} />}
    </div>
  )
}

// --- Sobre, Diagnóstico, Licenças, links ------------------------------------------------------------------------------

export function About() {
  const t = useT()
  const s = useEngineState()
  const [update, setUpdate] = useState<{ version: string; notes?: string; releasedAt?: string } | null>(null)
  const [refused, setRefused] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  useEffect(() => {
    const off = window.desktop?.onUpdate?.((u) => {
      setUpdate(u.state === 'downloaded' ? { version: u.version, notes: u.notes, releasedAt: u.releasedAt } : null)
      setRefused(u.state === 'refused' ? t(`upd.refused.${u.reason}`, { version: u.version }) : null)
    })
    return () => {
      off?.()
    }
  }, [t])
  const check = async () => {
    if (!window.desktop?.checkUpdate || checking) return
    setChecking(true)
    await window.desktop.checkUpdate().catch(() => null)
    setChecking(false)
  }
  const install = () => {
    if (update?.notes) savePendingWhatsNew({ version: update.version, notes: update.notes, releasedAt: update.releasedAt })
    window.desktop?.installUpdate?.()
  }
  const link = (href: string, label: string) => <a className="btn" href={href}>{label}</a>
  // As in production: App (version, update, command, phone, welcome), then Legal (usage data, licenses).
  return (
    <div data-testid="set-about">
    <h3 className="group-title">{t('sp.about.app')}</h3>
    <div className="card">
      <Row searchId="aboutVersion" title={t('sp.about.version')} desc={t('sp.about.versionDesc')}><code data-testid="about-version">{s?.engine.version ?? '…'}</code></Row>
      <Row searchId="aboutUpdate" title={t('sp.about.update')} desc={update ? t('sp.about.updateReady', { version: update.version }) : refused ?? t('sp.about.updateNone')}>
        {update && window.desktop?.installUpdate ? (
          <button type="button" className="btn primary" onClick={install}>{t('sp.about.install')}</button>
        ) : window.desktop?.checkUpdate ? (
          <button type="button" className="btn" disabled={checking} onClick={() => void check()}>{t(checking ? 'upd.checking' : 'upd.check')}</button>
        ) : null}
      </Row>
      <Row searchId="aboutCli" title={t('sp.about.cli')} desc={window.desktop ? t('sp.about.cliDesc') : `${t('sp.about.cliDesc')} ${t('sp.desktopOnly')}`}><code>{BRAND.id}</code></Row>
      <Row searchId="aboutMobile" title={t('sp.about.mobile')} desc={t('sp.about.mobileDesc')}>{link('#/configuracoes/compartilhar', t('sp.about.mobileOpen'))}</Row>
      <Row searchId="aboutWelcome" title={t('sp.about.welcome')} desc={t('sp.about.welcomeDesc')}>
        <button type="button" className="btn" data-testid="about-welcome" onClick={() => { try { localStorage.removeItem(`${BRAND.id}.onboarded`) } catch {} location.reload() }}>{t('sp.about.welcomeOpen')}</button>
      </Row>
    </div>
    <h3 className="group-title">{t('sp.about.legal')}</h3>
    <div className="card" data-testid="about-legal">
      <Row searchId="aboutUsage" title={t('sp.about.usage')} desc={t('sp.about.usageDesc')}>{null}</Row>
      <Row searchId="aboutLicenses" title={t('sp.about.licenses')} desc={t('sp.about.licensesDesc')}>{link('#/configuracoes/licencas', t('sp.about.open'))}</Row>
    </div>
    </div>
  )
}

export function Diagnostics() {
  const t = useT()
  const s = useEngineState()
  const convs = s?.conversations.filter((c) => !c.deleted) ?? []
  const failed = convs.filter((c) => c.lastTurn === 'failed')
  const facts: [Key, string][] = [['sp.diag.run', s?.engine.version ?? '…'], ['sp.diag.platform', window.desktop?.platform ?? navigator.platform],
    ['sp.diag.convs', String(convs.length)], ['sp.diag.working', String(convs.filter((c) => c.activeTurn).length)],
    ['sp.diag.attention', String(convs.reduce((n, c) => n + c.pendingAttention, 0))]]
  return (
    <>
      <h3 className="group-title">{t('sp.sec.live')}</h3>
      <div className="card" data-testid="set-diagnostics">
        {facts.map(([key, v]) => <Row key={key} title={t(key)} desc="">{<code className="path">{v}</code>}</Row>)}
      </div>
      <h3 className="group-title">{t('sp.sec.failures')}</h3>
      <div className="card" data-testid="diag-failures">
        {!failed.length && <p className="muted">{t('sp.diag.noFail')}</p>}
        {failed.map((c) => <Row key={c.id} title={c.title || c.id} desc={c.preview}><a className="btn" href={`#/c/${encodeURIComponent(c.id)}`}>{t('sp.about.open')}</a></Row>)}
      </div>
    </>
  )
}

/** Everything the build wrote to licenses.txt; the dev server has no build, so it shows the notices alone. */
export function Licenses() {
  const [text, setText] = useState(notices)
  useEffect(() => {
    void fetch('/licenses.txt').then(async (r) => {
      if (r.ok && r.headers.get('content-type')?.startsWith('text/plain')) setText(await r.text())
    })
  }, [])
  return <pre className="set-licenses" data-testid="set-licenses">{text}</pre>
}
