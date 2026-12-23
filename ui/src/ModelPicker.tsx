// AI, model, effort and access-level pickers for the composer toolbar (two separate chips, each with its own popover).
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { norm } from '../../shared/chat/find.js'
import type { AgentView, Level, ProviderId, ProviderModelView, TeamConfig } from '../../shared/views.js'
import { pickerModels } from '../../shared/modelPrefs.js'
import { memberOf, resolveAgentInTeam } from '../../shared/team.js'
import { Pop } from './App.js'
import { command, type Result } from './engine.js'
import { grantText } from './grantText.js'
import { useT } from './i18n.js'
import { CheckIcon, ChevronDownIcon, EffortIcon, FileIcon, LockIcon, PencilIcon, ProviderMark, SearchIcon, ShieldIcon, StarIcon, TerminalIcon, XIcon, type EffortLevel } from './icons.js'
import { toggleFavModel, usePrefs } from './prefs.js'
import { errorKey, name as providerName } from './status.js'
import { useEngineState, useStore } from './store.js'
import { hasClientSetting, useSetting } from './settingsStore.js'

export type PickerAi = {
  id: string
  name: string
  provider: ProviderId
  agent?: AgentView
}

const LEVELS: readonly Level[] = ['ask', 'edits', 'full']
const EFFORTS: readonly EffortLevel[] = ['low', 'medium', 'high']
const effortIconLevel = (v: string): EffortLevel =>
  v === 'low' || v === 'minimal' || v === 'off' || v === 'none' ? 'low'
    : v === 'high' || v === 'xhigh' || v === 'max' ? 'high'
      : 'medium'
const effortDisplayLabel = (v: string, t: ReturnType<typeof useT>): string =>
  v === 'low' || v === 'medium' || v === 'high' ? t(`hdr.effort.${v}`) : v.charAt(0).toUpperCase() + v.slice(1)

function modelEffortOptions(
  providerCapsEffort: boolean,
  models: readonly ProviderModelView[] | undefined,
  modelId: string,
): { efforts: readonly string[]; defaultEffort: string | null } {
  const trimmed = modelId.trim()
  const mv = trimmed ? models?.find((m) => m.id === trimmed) : undefined
  const efforts: readonly string[] = mv?.efforts !== undefined
    ? mv.efforts
    : (providerCapsEffort ? EFFORTS : [])
  if (!efforts.length) return { efforts: [], defaultEffort: null }
  const def = mv?.defaultEffort && efforts.includes(mv.defaultEffort)
    ? mv.defaultEffort
    : efforts.includes('medium') ? 'medium' : efforts[0]!
  return { efforts, defaultEffort: def }
}

const favKey = (provider: ProviderId, id: string): string => `${provider}:${id}`

function displayModelName(provider: ProviderId, raw: string, fallback: string, live?: readonly ProviderModelView[]): string {
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const foundLive = live?.find((m) => m.id === trimmed)
  if (foundLive) return foundLive.name
  const tail = trimmed.split('/').pop() || trimmed
  // Claude aliases (sonnet, opus…) read as names before the CLI's own list arrives.
  return provider === 'claude' && /^[a-z]+$/.test(tail) ? tail.charAt(0).toUpperCase() + tail.slice(1) : tail
}

export function ModelPicker(p: {
  ais: readonly PickerAi[]
  activeId: string
  projectId?: string | null
  sessionModel?: string | null
  /** In an existing conversation the model choice belongs to it (override), not to the agent. */
  convId?: string
  convModel?: string | null
  convProvider?: ProviderId | null
  convAccountId?: string | null
  teamNode?: string | null /* the org-chart node a delegated chat was opened for */
  locked: boolean
  onPickAi?: (id: string) => void | Promise<string | null | undefined>
}) {
  const t = useT()
  const s = useEngineState()
  const active = p.ais.find((a) => a.id === p.activeId) ?? p.ais[0]
  if (!active) return null
  const freshAgent = s?.agents.find((a) => a.id === active.id) ?? active.agent
  const projectTeam = p.projectId ? (s?.projects.find((x) => x.id === p.projectId)?.team ?? null) : null
  const eff = freshAgent
    ? resolveAgentInTeam(freshAgent, p.projectId ?? null, projectTeam, s?.personalTeam ?? null, p.convModel ?? null, p.convProvider ?? null, p.teamNode)
    : null
  const activeProvider: ProviderId = p.convProvider ?? eff?.provider ?? active.provider
  const providerStatus = s?.providers.find((x) => x.id === activeProvider)
  const chatOnly = !!providerStatus?.caps?.chatOnly
  const defaultModel = activeProvider === 'claude' ? 'sonnet' : ''
  const rawModel = p.convModel
    || (eff !== null ? (eff.model ?? defaultModel) : (p.sessionModel ?? defaultModel))
  const { efforts: activeEfforts, defaultEffort: activeDefaultEffort } = modelEffortOptions(
    !!providerStatus?.caps?.effort,
    providerStatus?.models,
    rawModel,
  )
  const effort: string | null = activeEfforts.length
    ? (freshAgent?.effort && activeEfforts.includes(freshAgent.effort) ? freshAgent.effort : activeDefaultEffort)
    : null
  const level: Level = eff?.level ?? freshAgent?.level ?? 'ask'
  const levelLabel = t(`hdr.level.${level}`)
  const effortLabel = effort ? effortDisplayLabel(effort, t) : null
  // "Mostrar esforço": the level's word or its bars (only a choice the person made changes this app's trigger).
  const word = useSetting('effortDisplay') === 'label' && hasClientSetting('effortDisplay')
  const modelShort = displayModelName(activeProvider, rawModel, t('mp.defaultShort'), providerStatus?.models)
  const modelTip = [active.name, rawModel || modelShort, effortLabel ? `${t('hdr.effortLabel')}: ${effortLabel}` : null].filter(Boolean).join(' · ')
  const modelAria = `${t('hdr.modelLabel')}: ${[active.name, modelShort, effortLabel].filter(Boolean).join(' · ')}`
  const accessAria = `${t('hdr.levelLabel')}: ${levelLabel}`

  return (
    <>
      <Pop
        className="pill chip-btn model-pill"
        popClassName="mp-pop"
        testid="model-chip"
        label={modelAria}
        title={modelTip}
        align="left"
        width={552}
        button={
          <>
            <ProviderMark provider={activeProvider} size={14} />
            <span className="model-name">{modelShort}</span>
            {effort && (word ? <span className="model-effort">{effortLabel}</span> : <EffortIcon level={effortIconLevel(effort)} size={12} />)}
            <ChevronDownIcon size={12} />
          </>
        }
      >
        {(close) => (
          <ModelPickerPanel
            ais={p.locked ? [active] : p.ais}
            activeId={active.id}
            projectId={p.projectId}
            sessionModel={p.sessionModel}
            convId={p.convId}
            convModel={p.convModel}
            convProvider={p.convProvider}
            convAccountId={p.convAccountId}
            teamNode={p.teamNode}
            locked={p.locked}
            onPickAi={p.onPickAi}
            done={close}
          />
        )}
      </Pop>
      {chatOnly ? (
        <span className="pill access-pill" data-testid="chat-only-chip" title={t('providers.chatOnly')}>
          <span className="access-label">{t('providers.chatOnly')}</span>
        </span>
      ) : (
        <Pop
          className="pill chip-btn access-pill"
          popClassName="access-pop"
          testid="access-chip"
          label={accessAria}
          title={accessAria}
          align="left"
          width={320}
          button={
            <span className="access-btn-in" data-level={level}>
              <ShieldIcon size={14} />
              <span className="access-label">{levelLabel}</span>
              <ChevronDownIcon size={12} />
            </span>
          }
        >
          {(close) => (
            <AccessPickerPanel
              ai={active}
              agent={freshAgent}
              projectId={p.projectId ?? null}
              projectTeam={projectTeam}
              personalTeam={s?.personalTeam ?? null}
              teamNode={p.teamNode}
              currentLevel={level}
              convId={p.convId}
              done={close}
            />
          )}
        </Pop>
      )}
    </>
  )
}

function AccessPickerPanel(p: {
  ai: PickerAi
  agent: AgentView | undefined
  projectId: string | null
  projectTeam: TeamConfig | null
  personalTeam: TeamConfig | null
  teamNode?: string | null
  currentLevel: Level
  convId?: string
  done(): void
}) {
  const t = useT()
  const attention = useStore((s) => (p.convId ? s.convs[p.convId]?.attention : undefined))
  const granted = Object.values(attention ?? {}).filter((a) => a.grant && a.level === p.currentLevel)
  const [saving, setSaving] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function pick(level: Level) {
    if (saving) return
    if (level === p.currentLevel) return p.done()
    setSaving(true)
    setErr(null)
    const projMember = p.projectId ? memberOf(p.projectTeam, p.ai.id, p.teamNode) : null
    const personalMember = memberOf(p.personalTeam, p.ai.id, p.teamNode)
    let r: Result | null
    if (p.projectId && p.projectTeam && projMember && (projMember.level !== null || (personalMember && personalMember.level !== null))) {
      r = await command('project.team', {
        projectId: p.projectId,
        team: {
          ...p.projectTeam,
          members: p.projectTeam.members.map((m) => (m === projMember ? { ...m, level } : m)),
        },
      })
    } else if (!p.projectTeam && p.personalTeam && personalMember && personalMember.level !== null) {
      r = await command('team.update', {
        team: {
          ...p.personalTeam,
          members: p.personalTeam.members.map((m) => (m === personalMember ? { ...m, level } : m)),
        },
      })
    } else {
      r = p.agent
        ? await command('agent.update', { agentId: p.ai.id, model: p.agent.model ?? '', level })
        : await command('agent.create', { agentId: p.ai.id, name: p.ai.name, provider: p.ai.provider, level })
      if (r && !r.ok && r.code === 'exists') {
        r = await command('agent.update', { agentId: p.ai.id, model: p.agent?.model ?? '', level })
      }
    }
    setSaving(false)
    if (r?.ok) p.done()
    else setErr(r?.code ?? 'offline')
  }

  const capabilities = [
    { id: 'read', label: t('mp.access.cap.read'), icon: <FileIcon size={13} />, autoAt: ['ask', 'edits', 'full'] as readonly Level[], risk: null as null | 'care' | 'high' },
    { id: 'edit', label: t('mp.access.cap.edit'), icon: <PencilIcon size={13} />, autoAt: ['edits', 'full'] as readonly Level[], risk: 'care' as const },
    { id: 'cmd', label: t('mp.access.cap.cmd'), icon: <TerminalIcon size={13} />, autoAt: ['full'] as readonly Level[], risk: 'high' as const },
  ]
  const autoCaps = capabilities.filter((c) => c.autoAt.includes(p.currentLevel))
  const askCaps = capabilities.filter((c) => !c.autoAt.includes(p.currentLevel))

  return (
    <div
      className="autonomy"
      data-testid="access-form"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          p.done()
        }
      }}
    >
      <div className="autonomy-head">
        <ProviderMark provider={p.ai.provider} size={15} />
        <div className="autonomy-head-text">
          <div className="autonomy-title">{p.ai.name}</div>
          <div className="autonomy-sub">{t('mp.access.subtitle')}</div>
        </div>
      </div>
      <div
        className="autonomy-dial"
        role="menu"
        aria-label={t('hdr.levelLabel')}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          const btns = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
          const at = btns.findIndex((b) => b === document.activeElement)
          if (at < 0) return
          const next = btns[(at + (e.key === 'ArrowRight' ? 1 : -1) + btns.length) % btns.length]
          if (!next) return
          e.preventDefault()
          next.focus()
        }}
      >
        {LEVELS.map((l) => (
          <button
            key={l}
            type="button"
            className="autonomy-stop"
            role="menuitemradio"
            aria-checked={p.currentLevel === l}
            data-level={l}
            disabled={saving}
            onClick={() => void pick(l)}
          >
            {t(`hdr.level.${l}`)}
          </button>
        ))}
      </div>
      <div className="autonomy-groups">
        <div className="autonomy-group">
          <div className="autonomy-group-head">
            <span>{t('mp.access.auto')}</span>
            <span className="autonomy-count">{autoCaps.length}</span>
          </div>
          {autoCaps.map((cap) => (
            <div key={cap.id} className="autonomy-cap">
              <span className="autonomy-cap-icon" aria-hidden="true">{cap.icon}</span>
              <span className="autonomy-cap-label">{cap.label}</span>
              {cap.risk && (
                <span className={`autonomy-risk autonomy-risk-${cap.risk}`}>
                  {t(`mp.access.risk.${cap.risk}`)}
                </span>
              )}
            </div>
          ))}
        </div>
        {askCaps.length > 0 && (
          <div className="autonomy-group">
            <div className="autonomy-group-head">
              <span>{t('mp.access.asks')}</span>
              <span className="autonomy-count">{askCaps.length}</span>
            </div>
            {askCaps.map((cap) => (
              <div key={cap.id} className="autonomy-cap autonomy-cap-locked">
                <span className="autonomy-cap-icon" aria-hidden="true">{cap.icon}</span>
                <span className="autonomy-cap-label">{cap.label}</span>
                <span className="autonomy-lock" aria-hidden="true"><LockIcon size={12} /></span>
              </div>
            ))}
          </div>
        )}
      </div>
      {granted.length > 0 && (
        <div className="autonomy-group" data-testid="granted">
          <div className="autonomy-group-head">
            <span>{t('card.inChat')}</span>
            <span className="autonomy-count">{granted.length}</span>
          </div>
          {granted.map((a) => {
            const { line } = grantText(a.grant!, t)
            return (
              <div key={a.id} className="autonomy-cap">
                <span className="autonomy-cap-icon" aria-hidden="true"><CheckIcon size={13} /></span>
                <span className="autonomy-cap-label autonomy-granted" title={line}>{line}</span>
                <button type="button" className="icon-btn autonomy-revoke" data-testid="revoke" aria-label={t('card.askAgain', { what: line })} title={t('card.askAgain', { what: line })}
                  onClick={() => void command('attention.revoke', { attentionId: a.id }).then((r) => setErr(r?.ok ? null : (r?.code ?? 'offline')))}>
                  <XIcon size={12} />
                </button>
              </div>
            )
          })}
        </div>
      )}
      {err && <p className="pop-error mp-err" role="alert">{t(errorKey(err))}</p>}
    </div>
  )
}

type ModelRow = {
  id: string
  name: string
  desc?: string
}

type AccountOption = {
  id: string
  label: string
  plan: string | null
  selected: boolean
}

function AccountDropdown({
  options,
  disabled,
  onSelect,
}: {
  options: readonly AccountOption[]
  disabled: boolean
  onSelect(accountId: string | null): void
}) {
  const t = useT()
  const labelId = useId()
  const listId = useId()
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const selectedIdx = Math.max(0, options.findIndex((o) => o.selected))
  const current = options[selectedIdx] ?? options[0]

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && e.target instanceof Node && !wrapRef.current.contains(e.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  useEffect(() => {
    if (!open) return
    const btn = listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[highlight]
    btn?.focus({ preventScroll: true })
    btn?.scrollIntoView({ block: 'nearest' })
  }, [open, highlight])

  const openMenu = (startIdx = selectedIdx) => {
    setHighlight(Math.max(0, Math.min(startIdx, options.length - 1)))
    setOpen(true)
  }

  const pick = (opt: AccountOption) => {
    setOpen(false)
    onSelect(opt.id || null)
    requestAnimationFrame(() => btnRef.current?.focus({ preventScroll: true }))
  }

  const onTriggerKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'Escape' && open) {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) openMenu(selectedIdx)
    }
  }

  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      btnRef.current?.focus({ preventScroll: true })
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight((i) => (i + 1) % options.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((i) => (i - 1 + options.length) % options.length)
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      setHighlight(0)
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      setHighlight(options.length - 1)
      return
    }
    if (e.key === 'Tab') {
      setOpen(false)
    }
  }

  if (!current) return null

  return (
    <div className="mp-account">
      <span className="mp-foot-label" id={labelId}>{t('hdr.account')}</span>
      <div className="mp-acc-wrap" ref={wrapRef}>
        <button
          ref={btnRef}
          type="button"
          className="mp-acc-btn"
          data-testid="model-account"
          aria-label={`${t('hdr.account')}: ${current.label}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          disabled={disabled}
          onClick={() => (open ? setOpen(false) : openMenu(selectedIdx))}
          onKeyDown={onTriggerKey}
        >
          <span className="mp-acc-val">{current.label}</span>
          {current.plan && <span className="mp-acc-plan">{current.plan}</span>}
          <ChevronDownIcon size={12} />
        </button>
        {open && (
          <div
            ref={listRef}
            id={listId}
            className="mp-acc-menu"
            role="listbox"
            aria-labelledby={labelId}
            onKeyDown={onListKey}
          >
            {options.map((opt, idx) => (
              <button
                key={opt.id || '__default'}
                type="button"
                role="option"
                className="mp-row mp-acc-opt"
                aria-selected={opt.selected}
                data-highlighted={idx === highlight || undefined}
                disabled={disabled}
                onMouseEnter={() => setHighlight(idx)}
                onClick={() => pick(opt)}
              >
                <span className="mp-row-body">
                  <span className="mp-row-name">{opt.label}</span>
                  {opt.plan && <span className="mp-row-desc">{opt.plan}</span>}
                </span>
                {opt.selected && (
                  <span className="mp-acc-active">
                    <span>{t('acc.active')}</span>
                    <CheckIcon size={13} />
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function ModelPickerPanel(p: {
  ais: readonly PickerAi[]
  activeId: string
  projectId?: string | null
  sessionModel?: string | null
  convId?: string
  convModel?: string | null
  convProvider?: ProviderId | null
  convAccountId?: string | null
  teamNode?: string | null /* the org-chart node a delegated chat was opened for */
  locked: boolean
  onPickAi?: (id: string) => void | Promise<string | null | undefined>
  done(): void
}) {
  const t = useT()
  const { lang, favModels } = usePrefs()
  const s = useEngineState()
  const [selectedId, setSelectedId] = useState(p.activeId)
  const [query, setQuery] = useState('')
  const [highlight, setHighlight] = useState(0)
  const [customOpen, setCustomOpen] = useState(false)
  const [customVal, setCustomVal] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const customRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const effortRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setSelectedId(p.activeId)
  }, [p.activeId])

  const selected = p.ais.find((a) => a.id === selectedId) ?? p.ais[0]!
  const freshAgent = s?.agents.find((a) => a.id === selected.id) ?? selected.agent
  const inConv = !!p.convId && selected.id === p.activeId
  const projectTeam = p.projectId ? (s?.projects.find((x) => x.id === p.projectId)?.team ?? null) : null
  const eff = freshAgent
    ? resolveAgentInTeam(freshAgent, p.projectId ?? null, projectTeam, s?.personalTeam ?? null, inConv ? (p.convModel ?? null) : null, inConv ? (p.convProvider ?? null) : null, inConv ? p.teamNode : null)
    : null
  const currentModel = (inConv ? p.convModel : null)
    || (eff !== null
      ? (eff.model ?? '')
      : ((selected.id === p.activeId ? p.sessionModel : undefined) ?? ''))
  const currentLevel: Level = eff?.level ?? freshAgent?.level ?? 'ask'
  const effectiveProvider: ProviderId = (inConv && p.convProvider) || eff?.provider || selected.provider
  const providerStatus = s?.providers.find((x) => x.id === effectiveProvider)
  const { efforts: modelEfforts, defaultEffort } = modelEffortOptions(
    !!providerStatus?.caps?.effort,
    providerStatus?.models,
    currentModel,
  )
  const supportsEffort = modelEfforts.length > 0
  const currentEffort: string | null = supportsEffort
    ? (freshAgent?.effort && modelEfforts.includes(freshAgent.effort) ? freshAgent.effort : defaultEffort)
    : null
  const currentAccount = (inConv ? p.convAccountId : null) || (eff?.accountId ?? freshAgent?.accountId ?? '')
  const accounts = useMemo(
    () => (s?.accounts ?? []).filter((a) => a.provider === effectiveProvider && (a.enabled !== false || a.id === currentAccount)),
    [s?.accounts, effectiveProvider, currentAccount],
  )
  const accountOptions = useMemo((): AccountOption[] => [
    ...(providerStatus?.enabled !== false || currentAccount === ''
      ? [{
          id: '',
          label: t('acc.default'),
          plan: providerStatus?.account ?? null,
          selected: currentAccount === '',
        }]
      : []),
    ...accounts.map((a): AccountOption => ({
      id: a.id,
      label: a.label,
      plan: a.plan ?? (a.login === 'no' ? t('acc.needsLogin') : null),
      selected: currentAccount === a.id,
    })),
  ], [accounts, currentAccount, providerStatus?.account, providerStatus?.enabled, t])

  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    if (customOpen) customRef.current?.focus({ preventScroll: true })
  }, [customOpen])

  const live = pickerModels(providerStatus?.models, providerStatus?.modelPrefs)
  const baseRows = useMemo((): ModelRow[] => {
    const presets = (live ?? []).map((m): ModelRow => ({ id: m.id, name: m.name, ...(m.description ? { desc: m.description } : {}) }))
    const trimmed = currentModel.trim()
    if (trimmed && !presets.some((m) => m.id === trimmed)) {
      presets.unshift({ id: trimmed, name: displayModelName(selected.provider, trimmed, trimmed) })
    }
    if (!presets.length) {
      return [{ id: '', name: t('hdr.modelDefault'), desc: t('mp.desc.default') }]
    }
    const fav = (m: ModelRow) => favModels.includes(favKey(selected.provider, m.id))
    return [...presets.filter(fav), ...presets.filter((m) => !fav(m))]
  }, [selected.provider, live, currentModel, favModels, t])

  const filteredRows = useMemo((): ModelRow[] => {
    const needle = norm(query, lang).trim()
    if (!needle) return baseRows
    return baseRows.filter((row) =>
      norm(row.name, lang).includes(needle)
      || norm(row.id, lang).includes(needle)
      || (row.desc ? norm(row.desc, lang).includes(needle) : false),
    )
  }, [baseRows, query, lang])

  // "Outro modelo…" is the last resort: no list from the CLI yet, or nothing in it matches the search.
  const showOther = !live?.length || filteredRows.length === 0
  const totalItems = filteredRows.length + (showOther ? 1 : 0)
  const activeIdx = Math.min(highlight, totalItems - 1)

  useEffect(() => {
    setHighlight(0)
  }, [query, selected.id])

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-highlighted="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeIdx, selected.id, query])

  const isRowSelected = (rowId: string): boolean => {
    const cur = currentModel.trim()
    if (cur) return cur === rowId
    if (selected.provider === 'claude') return rowId === 'sonnet'
    return rowId === ''
  }
  const currentModelName = baseRows.find((r) => isRowSelected(r.id))?.name
    ?? displayModelName(selected.provider, currentModel, t('mp.defaultShort'), providerStatus?.models)

  const aiLabel = (ai: PickerAi): string => (ai.name === providerName(ai.provider) ? ai.name : `${ai.name} · ${providerName(ai.provider)}`)

  const pickAi = async (id: string, focusIdx?: number) => {
    if (saving || id === selectedId) {
      if (focusIdx === undefined) requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }))
      return
    }
    const prev = selectedId
    setSelectedId(id)
    setQuery('')
    setCustomOpen(false)
    setErr(null)
    if (!p.locked && p.onPickAi) {
      setSaving(true)
      const fail = await p.onPickAi(id)
      setSaving(false)
      if (fail) {
        setSelectedId(prev)
        setErr(fail)
        return
      }
    }
    if (focusIdx !== undefined) {
      requestAnimationFrame(() => {
        railRef.current?.querySelectorAll<HTMLButtonElement>('button')[focusIdx]?.focus()
      })
    } else {
      requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }))
    }
  }

  async function saveAgent(patch: { model?: string; level?: Level; accountId?: string | null; effort?: string }, closeAfter: boolean) {
    if (saving) return
    setSaving(true)
    setErr(null)
    const nextModel = patch.model !== undefined ? patch.model.trim() : (freshAgent?.model ?? '')
    const nextLevel = patch.level ?? freshAgent?.level ?? 'ask'
    const nextAccount = patch.accountId !== undefined ? patch.accountId : (freshAgent?.accountId ?? null)
    const effortPatch = patch.effort !== undefined ? { effort: patch.effort } : {}
    const hasAccounts = accounts.length > 0
    let r = freshAgent
      ? await command('agent.update', {
          agentId: selected.id,
          model: nextModel,
          level: nextLevel,
          ...effortPatch,
          ...(hasAccounts ? { accountId: nextAccount } : {}),
        })
      : await command('agent.create', {
          agentId: selected.id,
          name: selected.name,
          provider: selected.provider,
          ...(nextModel ? { model: nextModel } : {}),
          level: nextLevel,
          ...effortPatch,
          ...(hasAccounts && nextAccount ? { accountId: nextAccount } : {}),
        })
    if (r && !r.ok && r.code === 'exists') {
      r = await command('agent.update', {
        agentId: selected.id,
        model: nextModel,
        level: nextLevel,
        ...effortPatch,
        ...(hasAccounts ? { accountId: nextAccount } : {}),
      })
    }
    setSaving(false)
    if (r?.ok) {
      if (closeAfter) p.done()
      return
    }
    setErr(r?.code ?? 'offline')
  }

  const pickAccount = async (accountId: string | null) => {
    if (saving) return
    if (inConv && p.convId) {
      setSaving(true)
      setErr(null)
      const r = await command('conversation.model', { conversationId: p.convId, model: p.convModel ?? '', provider: p.convProvider ?? null, accountId })
      setSaving(false)
      if (!r?.ok) setErr(r?.code ?? 'offline')
      return
    }
    const projMember = p.projectId ? memberOf(projectTeam, selected.id) : null
    const personalMember = memberOf(s?.personalTeam, selected.id)
    if (p.projectId && projectTeam && projMember && (projMember.accountId !== null || (personalMember && personalMember.accountId !== null))) {
      setSaving(true)
      setErr(null)
      const r = await command('project.team', {
        projectId: p.projectId,
        team: {
          ...projectTeam,
          members: projectTeam.members.map((m) => (m === projMember ? { ...m, accountId } : m)),
        },
      })
      setSaving(false)
      if (!r?.ok) setErr(r?.code ?? 'offline')
      return
    }
    if (!projectTeam && s?.personalTeam && personalMember && personalMember.accountId !== null) {
      setSaving(true)
      setErr(null)
      const r = await command('team.update', {
        team: {
          ...s.personalTeam,
          members: s.personalTeam.members.map((m) => (m === personalMember ? { ...m, accountId } : m)),
        },
      })
      setSaving(false)
      if (!r?.ok) setErr(r?.code ?? 'offline')
      return
    }
    await saveAgent({ accountId }, false)
  }

  const pickModel = async (model: string) => {
    if (!inConv || !p.convId) return saveAgent({ model }, true)
    if (saving) return
    setSaving(true)
    setErr(null)
    const r = await command('conversation.model', {
      conversationId: p.convId,
      model: model.trim(),
      provider: effectiveProvider,
    })
    setSaving(false)
    if (r?.ok) p.done()
    else setErr(r?.code ?? 'offline')
  }

  const openCustom = () => {
    setCustomVal(query.trim() || currentModel)
    setCustomOpen(true)
  }

  const submitCustom = (e: FormEvent) => {
    e.preventDefault()
    void pickModel(customVal)
  }

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      p.done()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight((i) => (i + 1) % totalItems)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((i) => (i - 1 + totalItems) % totalItems)
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      e.stopPropagation()
      const row = filteredRows[activeIdx]
      if (row) void pickModel(row.id)
      else openCustom()
      return
    }
    // Right at the end of the search text moves into the effort column, like production.
    if (e.key === 'ArrowRight' && e.currentTarget.selectionStart === query.length) {
      const level = effortRef.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
        ?? effortRef.current?.querySelector<HTMLButtonElement>('button')
      if (level) {
        e.preventDefault()
        level.focus()
      }
      return
    }
    if (e.key === 'ArrowLeft' && !query && !p.locked && p.ais.length > 1) {
      const btn = railRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
        ?? railRef.current?.querySelector<HTMLButtonElement>('button')
      if (btn) {
        e.preventDefault()
        btn.focus()
      }
    }
  }

  const onRailKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      p.done()
      return
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      searchRef.current?.focus({ preventScroll: true })
      return
    }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && p.ais.length > 1) {
      e.preventDefault()
      const idx = p.ais.findIndex((a) => a.id === selected.id)
      const nextIdx = idx < 0 ? 0 : (idx + (e.key === 'ArrowDown' ? 1 : -1) + p.ais.length) % p.ais.length
      const next = p.ais[nextIdx]
      if (next) void pickAi(next.id, nextIdx)
    }
  }

  const onPanelKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      p.done()
    }
  }

  return (
    <div className="mp" data-testid="model-form" onKeyDown={onPanelKey}>
      <div
        ref={railRef}
        className="mp-rail"
        role="toolbar"
        aria-orientation="vertical"
        aria-label={t('mp.providers')}
        onKeyDown={onRailKey}
      >
        {p.ais.map((ai) => {
          const isSelected = ai.id === selected.id
          return (
            <button
              key={ai.id}
              type="button"
              className="mp-ai"
              data-provider={ai.provider}
              aria-label={aiLabel(ai)}
              title={aiLabel(ai)}
              aria-pressed={isSelected}
              disabled={saving || (p.locked && !!p.convId && !isSelected)}
              onClick={() => void pickAi(ai.id)}
            >
              <ProviderMark provider={ai.provider} size={18} />
            </button>
          )
        })}
      </div>
      <div className="mp-main">
        <div className="mp-search">
          <SearchIcon size={14} />
          <input
            ref={searchRef}
            type="text"
            autoFocus
            role="combobox"
            aria-expanded="true"
            aria-autocomplete="list"
            aria-label={t('mp.search')}
            placeholder={t('mp.search')}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onSearchKey}
          />
        </div>

        <div ref={listRef} className="mp-list" role="listbox" aria-label={`${t('mp.models')} · ${aiLabel(selected)}`}>
          {filteredRows.length === 0 && query.trim() && (
            <p className="mp-empty">{t('mp.empty')}</p>
          )}
          {filteredRows.map((row, idx) => {
            const checked = isRowSelected(row.id)
            const highlighted = !customOpen && idx === activeIdx
            const starred = favModels.includes(favKey(selected.provider, row.id))
            return (
              <div key={row.id || '__default'} className="mp-row-wrap">
                <button
                  type="button"
                  role="option"
                  className="mp-row"
                  aria-selected={checked}
                  data-highlighted={highlighted || undefined}
                  disabled={saving}
                  title={row.desc ? `${row.name} · ${row.desc}` : row.name}
                  onMouseEnter={() => setHighlight(idx)}
                  onClick={() => void pickModel(row.id)}
                >
                  <ProviderMark provider={selected.provider} size={16} />
                  <span className="mp-row-name">{row.name}</span>
                  {checked && <span className="mp-check" aria-hidden="true"><CheckIcon size={14} /></span>}
                </button>
                {row.id && (
                  <button
                    type="button"
                    className="mp-star"
                    data-on={starred || undefined}
                    aria-pressed={starred}
                    aria-label={t(starred ? 'mp.favRemove' : 'mp.favAdd')}
                    title={t(starred ? 'mp.favRemove' : 'mp.favAdd')}
                    onClick={() => toggleFavModel(favKey(selected.provider, row.id))}
                  >
                    <StarIcon size={13} filled={starred} />
                  </button>
                )}
              </div>
            )
          })}

          {customOpen ? (
            <form className="mp-custom" onSubmit={submitCustom}>
              <input
                ref={customRef}
                type="text"
                value={customVal}
                placeholder={t('hdr.modelDefault')}
                aria-label={t('hdr.modelLabel')}
                onChange={(e) => setCustomVal(e.target.value)}
                // The picker lives inside the composer: its Enter (send) handler must not swallow this one.
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                  e.preventDefault()
                  e.stopPropagation()
                  void pickModel(customVal)
                }}
              />
              <button className="btn primary mp-custom-save" type="submit" disabled={saving}>
                {t('common.save')}
              </button>
            </form>
          ) : showOther && (
            <button
              type="button"
              role="option"
              className="mp-row mp-row-other"
              aria-selected={false}
              data-highlighted={activeIdx === filteredRows.length || undefined}
              onMouseEnter={() => setHighlight(filteredRows.length)}
              title={t('mp.otherDesc')}
              onClick={openCustom}
            >
              <span className="mp-row-name">{t('mp.other')}</span>
            </button>
          )}
        </div>
      </div>

      {/* Production's docked effort column: the selected model's levels beside the list. */}
      <div
        ref={effortRef}
        className="mp-effort"
        data-testid="model-effort"
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' || e.defaultPrevented) return
          e.preventDefault()
          searchRef.current?.focus({ preventScroll: true })
        }}
      >
        <div className="mp-effort-head">
          <span>{t('hdr.effortLabel')}</span>
          <span className="mp-effort-model">{currentModelName}</span>
        </div>
        {supportsEffort ? (
          <div
            className="mp-effort-list"
            role="radiogroup"
            aria-label={t('hdr.effortLabel')}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
              const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
              const at = rows.findIndex((r) => r === document.activeElement)
              const next = rows[Math.min(rows.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))]
              if (!next) return
              e.preventDefault()
              next.focus()
            }}
          >
            {modelEfforts.map((e) => {
              const on = currentEffort === e
              return (
                <button
                  key={e}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  tabIndex={on ? 0 : -1}
                  className="mp-row mp-effort-row"
                  disabled={saving}
                  onClick={() => void saveAgent({ effort: e }, false)}
                >
                  <span className="mp-row-name">{effortDisplayLabel(e, t)}</span>
                  {on
                    ? <span className="mp-check" aria-hidden="true"><CheckIcon size={14} /></span>
                    : e === defaultEffort && <span className="mp-effort-def">{t('mp.effort.default')}</span>}
                </button>
              )
            })}
          </div>
        ) : (
          <p className="mp-effort-none">{t('mp.effort.none')}</p>
        )}
        {(accounts.length > 0 || err) && (
          <div className="mp-foot">
            {accounts.length > 0 && (
              <AccountDropdown
                key={selected.id}
                options={accountOptions}
                disabled={saving || (p.locked && !!p.convId && effectiveProvider === 'antigravity')}
                onSelect={(accountId) => void pickAccount(accountId)}
              />
            )}
            {err && <p className="pop-error mp-err" role="alert">{t(errorKey(err))}</p>}
          </div>
        )}
      </div>
    </div>
  )
}
