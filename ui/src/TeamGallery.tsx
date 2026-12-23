// Ready-made teams on the Team page: the gallery, the dialog that gives each member an AI, and team file import/export.
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { botImportTarget } from '../../shared/botExport.js'
import { botAlreadyHere, parseTeamExport, teamOfExport, type AiPick, type TeamExport, type TeamExportMember } from '../../shared/teamExport.js'
import type { AccountView, ProviderId, ProviderStatus, TeamConfig } from '../../shared/views.js'
import { BotAvatar, parsePersona, type BotPersona } from './BotAvatar.js'
import { readyProvidersOf } from './Bots.js'
import { ConfirmDialog } from './ConvActionMenu.js'
import { make } from './engine.js'
import { useT } from './i18n.js'
import { BotIcon, ProviderMark, TeamIcon } from './icons.js'
import { buildModelOptions } from './modelOptions.js'
import { TEAM_TEMPLATES, teamOfTemplate } from './teamTemplates.js'
import { errorKey, PROVIDER_NAMES } from './status.js'
import { plainAgentOf, toast, useEngineState } from './store.js'
import './bots.css'

/** A team about to be added: from the library, a bot the person already has of that template is reused. */
export type TeamSetup = { team: TeamExport; library: boolean }

/** Whether a turn on this AI could start now: installed, turned on and signed in. */
export function aiReady(ai: { provider: ProviderId | '' | null; accountId?: string | null }, providers: readonly ProviderStatus[], accounts: readonly AccountView[]): boolean {
  const p = providers.find((x) => x.id === ai.provider)
  if (!p || (p.status !== 'ok' && p.status !== 'unverified')) return false
  if (!ai.accountId) return p.enabled !== false
  return accounts.some((a) => a.id === ai.accountId && a.enabled !== false && a.login !== 'no')
}

const NO_AI: AiPick = { provider: '', accountId: null, model: null }

function MemberAvatar({ m, persona = m.bot && parsePersona(JSON.stringify(m.bot.persona)), provider = '', size }: {
  m: TeamExportMember; persona?: BotPersona | null; provider?: ProviderId | ''; size: number
}) {
  if (persona) return <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={size} expr={persona.expr} />
  return (
    <span className="team-ai-av" style={{ width: size, height: size }} aria-hidden="true">
      {provider ? <ProviderMark provider={provider} size={Math.round(size * 0.55)} /> : <BotIcon size={Math.round(size * 0.6)} />}
    </span>
  )
}

const nameOf = (m: TeamExportMember): string => m.name || m.bot?.name || m.key

export function TeamGallery({ onPick }: { onPick(setup: TeamSetup): void }) {
  const t = useT()
  const pickFile = async (file: File) => {
    const team = parseTeamExport(await file.text())
    if (team) onPick({ team, library: false })
    else toast({ key: 'teams.importBad' })
  }
  return (
    <section className="team-gallery" data-testid="team-gallery" aria-label={t('teams.gallery')}>
      <div className="team-gallery-head">
        <div>
          <h3 className="bots-heading">{t('teams.gallery')}</h3>
          <p className="muted team-gallery-hint">{t('teams.galleryHint')}</p>
        </div>
        <label className="btn team-import" data-testid="team-import">
          {t('teams.import')}
          <input type="file" accept=".json,application/json" className="sr-only" onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            if (file) void pickFile(file)
          }} />
        </label>
      </div>
      <div className="bots-grid">
        {TEAM_TEMPLATES.map((tpl) => {
          const team = teamOfTemplate(tpl, t)
          return (
            <button key={tpl.id} type="button" className="bot-card" data-testid={`team-tpl-${tpl.id}`} onClick={() => onPick({ team, library: true })}>
              <div className="bot-card-head">
                <span className="team-tile" aria-hidden="true"><TeamIcon icon={tpl.icon} size={20} /></span>
                <div className="bot-card-meta">
                  <span className="bot-card-name">{team.name}</span>
                  <span className="bot-card-role">{t('sp.team.memberCount', { n: team.members.length })}</span>
                </div>
              </div>
              <span className="bot-card-desc">{t(tpl.description)}</span>
              <span className="team-card-members">
                {team.members.map((m) => (
                  <span key={m.key} className="team-card-member">
                    <MemberAvatar m={m} size={20} />
                    <span>{nameOf(m)}</span>
                  </span>
                ))}
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}

export function TeamSetupDialog({ setup, target, replaces, inherited, onSave, onClose }: {
  setup: TeamSetup
  target: string /* the project (or the personal default) the team goes to */
  replaces: boolean /* there is a team there already: ask first */
  inherited: boolean /* a project that follows the personal default gets its own team */
  onSave(team: TeamConfig): Promise<string | null>
  onClose(): void
}) {
  const t = useT()
  const s = useEngineState()
  const titleId = useId()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const running = useRef(false)
  const newIds = useRef(new Map<string, string>()) // bots made for this team: a retry finds them again instead of making more
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [checked, setChecked] = useState(false)
  const [asking, setAsking] = useState(false)

  const { team, library } = setup
  const agents = s?.agents ?? []
  const ready = readyProvidersOf(s?.providers ?? [])
  const readyIds = ready.map((p) => p.id)
  const [picks, setPicks] = useState<ReadonlyMap<string, AiPick>>(() => new Map(team.members.map((m) => [m.key, { ...NO_AI, ...botImportTarget(m, readyIds) }])))
  const pickOf = (m: TeamExportMember): AiPick => picks.get(m.key) ?? NO_AI
  const setPick = (m: TeamExportMember, pick: AiPick) => setPicks((prev) => new Map(prev).set(m.key, pick))

  const ais = ready.flatMap((p) => [
    { value: `${p.id}|`, label: PROVIDER_NAMES[p.id] },
    ...(s?.accounts ?? []).filter((a) => a.provider === p.id && a.enabled !== false && a.login !== 'no')
      .map((a: AccountView) => ({ value: `${p.id}|${a.id}`, label: `${PROVIDER_NAMES[p.id]} · ${a.label}` })),
  ])
  const valueOf = (p: AiPick) => (p.provider ? `${p.provider}|${p.accountId ?? ''}` : '')
  const pickFrom = (value: string): AiPick => {
    const [provider = '', accountId = ''] = value.split('|')
    return { provider: provider as ProviderId | '', accountId: accountId || null, model: null }
  }
  const values = new Set(team.members.map((m) => valueOf(pickOf(m))))
  const missing = team.members.filter((m) => !m.bot && !pickOf(m).provider)

  useEffect(() => {
    const d = dialogRef.current
    if (!d) return
    if (!d.open) d.showModal()
    return () => d.close()
  }, [])

  const add = async () => {
    if (running.current) return
    running.current = true
    setBusy(true)
    setErr(null)
    const fail = (code: string) => {
      running.current = false
      setBusy(false)
      setErr(code)
    }
    const agentOf = new Map<string, string>()
    for (const m of team.members) {
      if (!m.bot) {
        const r = await plainAgentOf(pickOf(m).provider as ProviderId)
        if ('code' in r) return fail(r.code)
        agentOf.set(m.key, r.id)
        continue
      }
      const same = JSON.stringify(m.bot)
      const here = newIds.current.has(same) ? undefined : botAlreadyHere(m.bot, agents, library)
      if (here) {
        agentOf.set(m.key, here.id)
        continue
      }
      const agentId = newIds.current.get(same) ?? crypto.randomUUID()
      newIds.current.set(same, agentId)
      const { provider, model } = botImportTarget(m.bot, readyIds)
      const r = await make('agent', { agentId, name: m.bot.name, provider, ...(model && { model }), instructions: m.bot.instructions,
        persona: JSON.stringify(m.bot.persona) })
      if (!r?.ok) return fail(r?.code ?? 'offline')
      agentOf.set(m.key, agentId)
    }
    const code = await onSave(teamOfExport(team, agentOf, picks, () => `m-${crypto.randomUUID().slice(0, 8)}`))
    if (code) return fail(code)
    onClose()
  }

  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (running.current) return
    setChecked(true)
    if (missing[0]) {
      dialogRef.current?.querySelector<HTMLSelectElement>(`[data-ai-of="${CSS.escape(missing[0].key)}"]`)?.focus()
      return
    }
    if (replaces) setAsking(true)
    else void add()
  }

  return (
    <dialog
      ref={dialogRef}
      className="bot-dialog team-dialog"
      data-testid="team-setup"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        if (!busy) onClose()
      }}
    >
      <form className="bot-dialog-form" onSubmit={submit} noValidate>
        <div className="bot-dialog-scroll">
          <header className="team-setup-head">
            <span className="team-tile" aria-hidden="true"><TeamIcon icon={team.icon} size={20} /></span>
            <div className="bot-card-meta">
              <h2 id={titleId} className="bot-creator-name">{team.name}</h2>
              <p className="muted team-setup-target">{t(inherited ? 'teams.overInherited' : 'teams.for', { project: target })}</p>
            </div>
          </header>
          <p className="team-setup-hint">{t('teams.setupHint')}</p>
          {!ready.length && <p className="muted bot-no-provider">{t('bots.noProvider')} <a href="#/configuracoes/provedores" data-testid="team-setup-providers">{t('onb.moreAis')}</a></p>}

          <label className="team-setup-all">
            <span>{t('teams.sameAi')}</span>
            <select className="bot-input bot-input-select" data-testid="team-ai-all" disabled={busy || !ready.length}
              value={values.size === 1 ? [...values][0] : ''}
              onChange={(e) => setPicks(new Map(team.members.map((m) => [m.key, pickFrom(e.target.value)])))}>
              <option value="">{t('teams.sameAiPick')}</option>
              {ais.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </label>

          <ul className="team-setup-list" aria-label={t('teams.members')}>
            {team.members.map((m) => {
              const pick = pickOf(m)
              const here = m.bot && botAlreadyHere(m.bot, agents, library)
              const own = here ? here.provider : m.bot ? botImportTarget(m.bot, readyIds).provider : ''
              const ownOff = !!here?.provider && !pick.provider && !aiReady(here, s?.providers ?? [], s?.accounts ?? [])
              const persona = here ? parsePersona(here.persona) : undefined // the person's own bot, as they changed it
              const name = m.name || here?.name || nameOf(m)
              const wrong = checked && !m.bot && !pick.provider
              return (
                <li key={m.key} className="team-setup-row" data-testid="team-setup-row" data-member={m.key} data-wrong={wrong || undefined}>
                  <MemberAvatar m={m} persona={persona} provider={pick.provider} size={36} />
                  <div className="team-setup-who">
                    <span className="team-setup-name">
                      <span>{name}</span>
                      {m.key === team.leader && <span className="team-leader-badge">{t('teams.leader')}</span>}
                    </span>
                    <span className="team-setup-role">{m.role || persona?.role || m.bot?.persona.role || t('bots.defaultRole')}</span>
                    <span className="team-setup-note" data-wrong={ownOff || (!m.bot && !pick.provider) || undefined}>
                      {t(ownOff ? 'teams.botAiOff' : m.bot ? (here ? 'teams.botHere' : 'teams.botNew') : pick.provider ? 'teams.plain' : 'teams.plainNeeds')}
                    </span>
                  </div>
                  <div className="team-setup-ai">
                    <select className="bot-input bot-input-select" data-testid="team-ai" data-ai-of={m.key} aria-label={t('teams.aiOf', { name })}
                      aria-invalid={wrong || undefined} disabled={busy} value={valueOf(pick)} onChange={(e) => setPick(m, pickFrom(e.target.value))}>
                      <option value="">{own ? t('teams.botsAi', { ai: PROVIDER_NAMES[own] }) : t('bots.aiLabel', { ai: t('bots.aiUnset') })}</option>
                      {ais.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                    {pick.provider && (
                      <select className="bot-input bot-input-select" data-testid="team-model" aria-label={t('teams.modelOf', { name })}
                        disabled={busy} value={pick.model ?? ''} onChange={(e) => setPick(m, { ...pick, model: e.target.value || null })}>
                        {buildModelOptions(pick.provider, ready.find((p: ProviderStatus) => p.id === pick.provider), t('mp.defaultShort'), [pick.model])
                          .map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </div>

        {checked && missing.length > 0 && <p className="pop-error bot-dialog-err" role="alert">{t('teams.missing', { names: missing.map(nameOf).join(', ') })}</p>}
        {err && <p className="pop-error bot-dialog-err" role="alert" data-testid="team-setup-err">{t(errorKey(err))} {t('teams.partial')}</p>}

        <footer className="bot-dialog-foot">
          <span className="muted team-setup-keep">{t('teams.botsKeep')}</span>
          <button className="btn ghost" type="button" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
          <button className="btn primary" type="submit" data-testid="team-setup-add" disabled={busy}>{t(busy ? 'teams.adding' : 'teams.add')}</button>
        </footer>
      </form>
      {asking && (
        <ConfirmDialog
          testid="confirm-team-replace"
          title={t('teams.replaceTitle')}
          body={t('teams.replaceBody', { name: team.name, project: target })}
          confirm={t('teams.replaceDo')}
          onClose={() => setAsking(false)}
          onConfirm={() => void add()}
        />
      )}
    </dialog>
  )
}
