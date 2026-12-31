// Bots page, one place per tab: the person's bots (#/bots, #/bots/ver/<id> shows one of them), channels (#/bots/canais) and the
// gallery of templates (#/bots/galeria), plus the modal character creator.
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { getTeamLeaderMember, isTeamLeader, resolveTeam, setTeamLeader, unsetTeamLeader } from '../../shared/team.js'
import type { AgentView, ConversationEntry, ProjectView, ProviderId, ProviderStatus, TeamConfig } from '../../shared/views.js'
import { ConfirmDialog } from './ConvActionMenu.js'
import {
  BOT_COLORS,
  BOT_EXPRS,
  BOT_SHAPES,
  BotAvatar,
  parseChannel,
  parsePersona,
  type BotColor,
  type BotExpr,
  type BotPersona,
} from './BotAvatar.js'
import { botTemplate, botTemplates, type BotTemplate } from './botTemplates.js'
import { once } from '../../shared/once.js'
import { command, make, makeChat, postJson } from './engine.js'
import { useT } from './i18n.js'
import { BotIcon, ChevronDownIcon, PlusIcon, SearchIcon } from './icons.js'
import { EmptyState } from './EmptyState.js'
import { botProjects, filterConvsByTitle } from '../../shared/sidebar.js'
import { MemoryScope, useMemoryFacts } from './Memory.js'
import { errorKey, PROVIDER_NAMES } from './status.js'
import { clearBotsIntent, deleteBot, failed, setScope, toast, useEngineState, useBotsIntent, useScope } from './store.js'
import { botExportOf, botImportTarget, buildInstructions, MAX_SKILL_CHARS, MAX_SKILLS, parseBotExport, SKILLS_BLOCK, stripSkillsBlock } from '../../shared/botExport.js'
import './bots.css'

export function readyProvidersOf(providers: readonly ProviderStatus[]): ProviderStatus[] {
  return providers.filter(
    (p) => p.found && p.enabled !== false && p.id !== 'openai' && (p.status === 'ok' || p.status === 'unverified'),
  )
}


const EXPR_KEYS: Record<BotExpr, Key> = {
  neutro: 'bots.expr.neutro',
  pensando: 'bots.expr.pensando',
  curioso: 'bots.expr.curioso',
  focado: 'bots.expr.focado',
  feliz: 'bots.expr.feliz',
  surpreso: 'bots.expr.surpreso',
  preocupado: 'bots.expr.preocupado',
  sonolento: 'bots.expr.sonolento',
  calma: 'bots.expr.calma',
}

const SHAPE_KEYS: Record<string, Key> = {
  petala: 'bots.shape.petala',
  flor: 'bots.shape.flor',
  estrela: 'bots.shape.estrela',
  coracao: 'bots.shape.coracao',
  nuvem: 'bots.shape.nuvem',
  diamante: 'bots.shape.diamante',
  escudo: 'bots.shape.escudo',
  esbelta: 'bots.shape.esbelta',
  bolso: 'bots.shape.bolso',
}

const COLOR_KEYS: Record<string, Key> = {
  azul: 'bots.color.azul',
  agua: 'bots.color.agua',
  violeta: 'bots.color.violeta',
  rosa: 'bots.color.rosa',
  coral: 'bots.color.coral',
  laranja: 'bots.color.laranja',
  amarelo: 'bots.color.amarelo',
  lima: 'bots.color.lima',
}

function colorSphereBg(c: BotColor): string {
  const hi = `hsl(${c.h} ${Math.min(c.s + 4, 96)}% ${Math.min(94, c.l + 12)}%)`
  const body = `hsl(${c.h} ${c.s}% ${c.l}%)`
  const edge = `hsl(${c.h} ${Math.min(c.s + 6, 92)}% ${Math.max(40, Math.min(50, c.l - 31))}%)`
  return `radial-gradient(circle at 35% 30%, ${hi} 0%, ${body} 48%, ${edge} 100%)`
}

function parseRawPersona(s: string | null | undefined): Record<string, unknown> {
  if (!s) return {}
  try {
    const raw: unknown = JSON.parse(s)
    return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function SkillChips({ skills }: { skills: readonly string[] }) {
  if (!skills.length) return null
  const shown = skills.slice(0, 2)
  const extra = skills.length - shown.length
  return (
    <div className="bot-skills">
      {shown.map((skill, i) => (
        <span key={`${skill}-${i}`} className="bot-skill">{skill}</span>
      ))}
      {extra > 0 && <span className="bot-skill">+{extra}</span>}
    </div>
  )
}

type CreatorState =
  | { mode: 'create'; tpl: BotTemplate | null; projectId?: string | null; suggestedName?: string }
  | { mode: 'edit'; agentId: string }

/** Up to this many bots fit at a glance; search and project come after. */
const FIND_FROM = 7
const NO_PROJECT = '-'

const showBot = (agentId: string) => { location.hash = `#/bots/ver/${encodeURIComponent(agentId)}` }

export function Bots({ hash }: { hash: string }) {
  const t = useT()
  const s = useEngineState()
  const scope = useScope()
  const [creator, setCreator] = useState<CreatorState | null>(null)
  const [creatingChannel, setCreatingChannel] = useState(false)
  const [openingId, setOpeningId] = useState<string | null>(null)
  const [openErr, setOpenErr] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState('') // a project id, NO_PROJECT, or '' for all
  const tab = hash.startsWith('#/bots/galeria') ? 'gallery' : hash.startsWith('#/bots/canais') ? 'channels' : 'yours'
  const wanted = hash.startsWith('#/bots/ver/') ? hash.slice('#/bots/ver/'.length) : null
  const intent = useBotsIntent()
  const seenIntent = useRef<number | null>(null)
  useEffect(() => {
    if (!intent || intent.n === seenIntent.current) return
    seenIntent.current = intent.n
    clearBotsIntent(intent.n)
    if (intent.kind === 'new-bot') {
      setCreatingChannel(false)
      setCreator({
        mode: 'create',
        tpl: null,
        ...(intent.projectId !== undefined ? { projectId: intent.projectId } : {}),
        ...(intent.suggestedName !== undefined ? { suggestedName: intent.suggestedName } : {}),
      })
    } else {
      setCreator(null)
      setCreatingChannel(true)
    }
  }, [intent])

  const projects = (s?.projects ?? []).filter((p) => !p.archived)
  const projectNames = new Map<string, string>((s?.projects ?? []).map((p) => [p.id, p.name]))
  const agentsById = new Map<string, AgentView>((s?.agents ?? []).map((a) => [a.id, a]))
  const convsById = new Map<string, ConversationEntry>((s?.conversations ?? []).map((c) => [c.id, c]))

  const bots = useMemo(() => {
    const names = new Map((s?.projects ?? []).map((p) => [p.id, p.name]))
    const places = botProjects(s?.conversations ?? [], s?.projects ?? [])
    return (s?.agents ?? []).flatMap((agent) => {
      if (agent.archived) return []
      const persona = parsePersona(agent.persona)
      if (!persona) return []
      const projectIds = places.get(agent.id) ?? []
      const role = persona.role || botTemplate(t, persona.template)?.role || t('bots.defaultRole')
      return [{ agent, persona, role, projectIds, title: [agent.name, role, persona.description, ...persona.skills, ...projectIds.map((id) => names.get(id))].join(' ') }]
    })
  }, [s?.agents, s?.conversations, s?.projects, t])
  const botProjectIds = new Set(bots.flatMap((b) => b.projectIds))
  const filterProjects = (s?.projects ?? []).filter((p) => botProjectIds.has(p.id))
  const project = picked === NO_PROJECT || botProjectIds.has(picked) ? picked : ''
  const canFind = bots.length >= FIND_FROM || !!query || !!project
  const shownBots = filterConvsByTitle(bots, query).filter((b) => !project || (project === NO_PROJECT ? !b.projectIds.length : b.projectIds.includes(project)))

  // A link to one bot (just created, imported, or named in a chat): no filter may hide it, and it takes the focus once.
  const wantedId = wanted && bots.find((b) => encodeURIComponent(b.agent.id) === wanted)?.agent.id
  const shownWanted = useRef<string | null>(null)
  useEffect(() => {
    if (!wantedId) shownWanted.current = null
    else if (shownWanted.current !== wantedId) {
      if (query || picked) return setQuery(''), setPicked('')
      const card = document.getElementById(`bot-${wantedId}`)
      if (!card) return
      shownWanted.current = wantedId
      card.scrollIntoView({ block: 'center' })
      card.querySelector<HTMLElement>('.bot-card-open')?.focus({ preventScroll: true })
    }
  }, [wantedId, query, picked])

  const channels = (s?.conversations ?? []).flatMap((conv) => {
    if (conv.archived) return []
    const ch = parseChannel(conv.channel)
    if (!ch || !Array.isArray(ch.members)) return []
    const name = ch.name || conv.title.replace(/^#\s*/, '')
    const projectName = (conv.projectId ? projectNames.get(conv.projectId) : undefined) ?? t('side.noProject')
    const leaderAgent = agentsById.get(conv.agentId)
    const leaderPersona = parsePersona(leaderAgent?.persona)
    const members = ch.members.flatMap((mid) => {
      const mc = convsById.get(mid)
      if (!mc) return []
      const ma = agentsById.get(mc.agentId)
      if (!ma) return []
      const mp = parsePersona(ma.persona)
      return [{
        id: mid,
        name: ma.name,
        shape: mp?.avatar.shape ?? 1,
        color: mp?.avatar.color ?? ma.color,
        expr: mp?.expr ?? ('feliz' as BotExpr),
      }]
    })
    return [{
      conv,
      name,
      projectName,
      leader: leaderAgent ? {
        name: leaderAgent.name,
        shape: leaderPersona?.avatar.shape ?? 1,
        color: leaderPersona?.avatar.color ?? leaderAgent.color,
        expr: leaderPersona?.expr ?? ('feliz' as BotExpr),
      } : null,
      members,
    }]
  })

  const editingBot = creator?.mode === 'edit'
    ? (bots.find((b) => b.agent.id === creator.agentId) ?? null)
    : null

  const readyProviders = readyProvidersOf(s?.providers ?? [])

  const enterBotChat = async (agent: AgentView) => {
    if (openingId) return
    setOpenErr(null)
    const directConvs = (s?.conversations ?? [])
      .filter((c) => !c.archived && c.agentId === agent.id && !parseChannel(c.channel))
      .sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0))
    const conv = (scope ? directConvs.find((c) => c.projectId === scope) : undefined) ?? directConvs[0]
    if (conv) {
      location.hash = `#/c/${encodeURIComponent(conv.id)}`
      return
    }
    const teamProject = projects.find((p) => p.team?.members.some((m) => m.agentId === agent.id))
    const targetProjectId = (scope && projects.some((p) => p.id === scope) ? scope : null) ?? teamProject?.id ?? null
    setOpeningId(agent.id)
    const conversationId = crypto.randomUUID()
    const r = await command('conversation.create', {
      conversationId,
      agentId: agent.id,
      title: agent.name,
      ...(targetProjectId ? { projectId: targetProjectId } : {}),
    })
    setOpeningId(null)
    if (!r?.ok) {
      setOpenErr(r?.code ?? 'offline')
      return
    }
    location.hash = `#/c/${encodeURIComponent(conversationId)}`
  }

  return (
    <div className="body content-body" data-testid="bots">
      <div className="content bots">
        <header className="page-head">
          <h2 className="page-title">{t('bots.title')}</h2>
          <div className="page-head-actions">
            {tab === 'yours' && (
              <>
                <label className="btn bots-import" data-testid="bot-import">
                  {t('bots.import')}
                  <input type="file" accept=".json,application/json" onChange={(e) => {
                    const file = e.currentTarget.files?.[0]
                    e.currentTarget.value = ''
                    if (file) void importBot(file, readyProviders.map((p) => p.id))
                  }} />
                </label>
                <a className="btn primary" href="#/bots/galeria" data-testid="bot-new">{t('cmd.newBot')}</a>
              </>
            )}
            {tab === 'channels' && bots.length >= 2 && (
              <button
                type="button"
                className="btn primary"
                data-testid="channel-new"
                aria-expanded={creatingChannel}
                onClick={() => {
                  setCreator(null)
                  setCreatingChannel((v) => !v)
                }}
              >
                {t('ch.new')}
              </button>
            )}
          </div>
        </header>
        <p className="muted page-desc">{t(tab === 'gallery' ? 'bots.galleryDesc' : tab === 'channels' ? 'ch.desc' : 'bots.desc')}</p>
        <nav className="seg bots-tabs" aria-label={t('bots.title')}>
          {([['yours', '#/bots', 'bots.yours', bots.length], ['channels', '#/bots/canais', 'ch.title', channels.length], ['gallery', '#/bots/galeria', 'bots.gallery', 0]] as const).map(([id, href, label, n]) => (
            <a key={id} className="seg-opt" href={href} aria-current={tab === id ? 'page' : undefined} data-testid={`bots-tab-${id}`}>
              {t(label)}{n > 0 && <span className="muted bots-tab-n">{n}</span>}
            </a>
          ))}
        </nav>

        {tab === 'yours' && (
          <section className="bots-sec" aria-label={t('bots.yours')}>
            {openErr && <p className="pop-error" role="alert">{t(errorKey(openErr))}</p>}
            {s && bots.length === 0 && (
              <EmptyState
                testid="bots-empty"
                icon={<BotIcon size={22} />}
                title={t('bots.empty')}
                hint={t('bots.emptyHint')}
                action={<a className="btn primary" href="#/bots/galeria" data-testid="bots-open-gallery">{t('bots.openGallery')}</a>}
              />
            )}
            {canFind && (
              <div className="bots-find">
                <label className="search-box">
                  <SearchIcon size={14} />
                  <input type="search" data-testid="bots-search" value={query} placeholder={t('bots.search')} aria-label={t('bots.search')} onChange={(e) => setQuery(e.target.value)} />
                </label>
                <span className="select">
                  <select data-testid="bots-project" aria-label={t('rt.project')} value={project} onChange={(e) => setPicked(e.target.value)}>
                    <option value="">{t('side.allProjects')}</option>
                    {filterProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                    {bots.some((b) => !b.projectIds.length) && <option value={NO_PROJECT}>{t('side.noProject')}</option>}
                  </select>
                  <ChevronDownIcon size={14} />
                </span>
                <span className="muted bots-shown" role="status" data-testid="bots-shown">
                  {(query.trim() || project) && t('bots.shown', { n: shownBots.length, total: bots.length })}
                </span>
              </div>
            )}
            {bots.length > 0 && shownBots.length === 0 && (
              <EmptyState
                variant="no-results"
                testid="bots-none"
                title={t('bots.noneFound')}
                actionLabel={t('bots.showAll')}
                onAction={() => (setQuery(''), setPicked(''))}
              />
            )}
            {shownBots.length > 0 && (
              <div className="bots-grid" role="list">
                {shownBots.map(({ agent, persona, role, projectIds }) => (
                  <div
                    key={agent.id}
                    id={`bot-${agent.id}`}
                    role="listitem"
                    aria-disabled={openingId === agent.id || undefined}
                    data-editing={editingBot?.agent.id === agent.id || undefined}
                    data-wanted={wantedId === agent.id || undefined}
                    className="bot-card bot-card-own"
                    data-drop-bot={agent.id}
                  >
                    <div className="bot-card-head">
                      <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={40} expr={persona.expr} />
                      <div className="bot-card-meta">
                        <button type="button" className="bot-card-name bot-card-open" onClick={() => void enterBotChat(agent)}>{agent.name}</button>
                        <span className="bot-card-role">{role}</span>
                      </div>
                    </div>
                    {persona.description && <span className="bot-card-desc">{persona.description}</span>}
                    <SkillChips skills={persona.skills} />
                    <span className="muted bot-card-ai" data-testid="bot-ai-label">
                      {t('bots.aiLabel', { ai: agent.provider ? PROVIDER_NAMES[agent.provider] : t('bots.aiUnset') })}
                    </span>
                    <div className="bot-card-foot">
                      <span className="muted bot-card-project">
                        {projectNames.get(project && project !== NO_PROJECT ? project : projectIds[0] ?? '') ?? t('side.noProject')}
                      </span>
                      <button
                        type="button"
                        className="bot-edit-btn"
                        data-testid={`bot-delete-${agent.id}`}
                        aria-label={`${t(projectIds.length === 1 ? 'side.bot.removeFromProject' : 'bots.delete')}: ${agent.name}`}
                        onClick={() => {
                          if (confirm(t('bots.deleteAsk', { name: agent.name }))) void deleteBot(s?.projects ?? [], agent.id)
                        }}
                      >
                        {t(projectIds.length === 1 ? 'side.bot.removeFromProject' : 'bots.delete')}
                      </button>
                      <button
                        type="button"
                        className="bot-edit-btn"
                        data-testid={`bot-export-${agent.id}`}
                        aria-label={`${t('bots.export')}: ${agent.name}`}
                        onClick={() => exportBot(agent)}
                      >
                        {t('bots.export')}
                      </button>
                      <button
                        type="button"
                        className="bot-edit-btn"
                        data-testid={`bot-edit-${agent.id}`}
                        aria-label={`${t('bots.edit')}: ${agent.name}`}
                        onClick={() => {
                          setCreatingChannel(false)
                          setCreator({ mode: 'edit', agentId: agent.id })
                        }}
                      >
                        {t('bots.edit')}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {tab === 'channels' && (
          <section className="bots-sec" aria-label={t('ch.title')}>
            {creatingChannel && bots.length >= 2 && (
              <ChannelForm
                bots={bots}
                projects={projects}
                personalTeam={s?.personalTeam ?? null}
                onCancel={() => setCreatingChannel(false)}
              />
            )}

            {channels.length > 0 ? (
              <div className="bots-grid">
                {channels.map((ch) => (
                  <button
                    key={ch.conv.id}
                    type="button"
                    className="bot-card ch-card"
                    onClick={() => {
                      if (ch.conv.projectId) setScope(ch.conv.projectId)
                      location.hash = `#/c/${encodeURIComponent(ch.conv.id)}`
                    }}
                  >
                    <div className="ch-card-head">
                      <span className="bot-card-name"># {ch.name}</span>
                      <span className="muted bot-card-project">{ch.projectName}</span>
                    </div>
                    <div className="ch-avatars">
                      {ch.leader && (
                        <BotAvatar shape={ch.leader.shape} color={ch.leader.color} size={28} expr={ch.leader.expr} hat label={ch.leader.name} />
                      )}
                      {ch.members.map((m) => (
                        <BotAvatar key={m.id} shape={m.shape} color={m.color} size={28} expr={m.expr} label={m.name} />
                      ))}
                    </div>
                  </button>
                ))}
              </div>
            ) : bots.length >= 2 ? (
              !creatingChannel && <p className="muted">{t('ch.empty')}</p>
            ) : null}
            {/* A channel takes two bots: with fewer the form could never be sent. */}
            {s && bots.length < 2 && (
              <EmptyState
                testid="channels-need-bots"
                icon={<BotIcon size={22} />}
                title={t('ch.needBots')}
                hint={t('bots.emptyHint')}
                action={<a className="btn primary" href="#/bots/galeria">{t('bots.openGallery')}</a>}
              />
            )}
          </section>
        )}

        {tab === 'gallery' && <section className="bots-sec" aria-label={t('bots.gallery')}>
          <div className="bots-grid">
            <button
              type="button"
              className="bot-card bot-card-blank"
              data-testid="bot-new-blank"
              aria-pressed={creator?.mode === 'create' && creator.tpl === null}
              onClick={() => {
                setCreatingChannel(false)
                setCreator({ mode: 'create', tpl: null })
              }}
            >
              <div className="bot-card-head">
                <span className="bot-blank-icon" aria-hidden="true">
                  <PlusIcon size={20} />
                </span>
                <div className="bot-card-meta">
                  <span className="bot-card-name">{t('bots.newBlank')}</span>
                  <span className="bot-card-role">{t('bots.newBlankRole')}</span>
                </div>
              </div>
              <span className="bot-card-desc">{t('bots.newBlankDesc')}</span>
            </button>

            {botTemplates(t).map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="bot-card"
                data-testid={`bot-tpl-${tpl.id}`}
                aria-pressed={creator?.mode === 'create' && creator.tpl?.id === tpl.id}
                onClick={() => {
                  setCreatingChannel(false)
                  setCreator({ mode: 'create', tpl })
                }}
              >
                <div className="bot-card-head">
                  <BotAvatar shape={tpl.avatar.shape} color={tpl.avatar.color} size={40} />
                  <div className="bot-card-meta">
                    <span className="bot-card-name">{tpl.name}</span>
                    <span className="bot-card-role">{tpl.role}</span>
                  </div>
                </div>
                <span className="bot-card-desc">{tpl.description}</span>
                <SkillChips skills={tpl.skills} />
              </button>
            ))}
          </div>
        </section>}

        {creator?.mode === 'create' && (
          <BotCreatorDialog
            key={`create:${creator.tpl?.id ?? 'blank'}:${creator.projectId ?? ''}`}
            mode="create"
            tpl={creator.tpl}
            projectId={creator.projectId}
            suggestedName={creator.suggestedName}
            providers={readyProviders}
            projects={projects}
            {...(tab === 'gallery' && { onCreated: (id: string) => (setCreator(null), showBot(id)) })}
            onCancel={() => setCreator(null)}
          />
        )}

        {editingBot && (
          <BotCreatorDialog
            key={`edit:${editingBot.agent.id}`}
            mode="edit"
            agent={editingBot.agent}
            persona={editingBot.persona}
            providers={readyProviders}
            onCancel={() => setCreator(null)}
          />
        )}
      </div>
    </div>
  )
}

type BotCreatorProps =
  | {
      mode: 'create'
      tpl: BotTemplate | null
      projectId?: string | null
      suggestedName?: string
      providers: ProviderStatus[]
      projects: ProjectView[]
      /** From the gallery the person sees the bot among theirs; without it, the bot's chat opens. */
      onCreated?(agentId: string): void
      onCancel(): void
    }
  | {
      mode: 'edit'
      agent: AgentView
      persona: BotPersona
      providers: ProviderStatus[]
      onCancel(): void
    }

function BotCreatorDialog(props: BotCreatorProps) {
  const t = useT()
  const scope = useScope()
  const appState = useEngineState()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const baseId = useId()
  const titleId = `${baseId}-title`
  const nameId = `${baseId}-name`
  const roleId = `${baseId}-role`
  const descId = `${baseId}-desc`
  const aiSelectId = `${baseId}-ai`
  const projectSelectId = `${baseId}-project`
  const skillInputId = `${baseId}-skill`
  const instrId = `${baseId}-instr`

  const providers = props.providers
  const projects = props.mode === 'create' ? props.projects : []

  const [name, setName] = useState(() =>
    props.mode === 'edit' ? props.agent.name : (props.tpl?.name ?? props.suggestedName ?? ''),
  )
  const [role, setRole] = useState(() =>
    props.mode === 'edit'
      ? (props.persona.role ?? botTemplate(t, props.persona.template)?.role ?? '')
      : (props.tpl?.role ?? ''),
  )
  const [description, setDescription] = useState(() =>
    props.mode === 'edit'
      ? (props.persona.description ?? '')
      : (props.tpl?.description ?? ''),
  )
  const [provider, setProvider] = useState<ProviderId | ''>(() =>
    props.mode === 'edit' ? props.agent.provider : '',
  )
  const [projectId, setProjectId] = useState<string>(() => {
    const initial = props.mode === 'create' && props.projectId !== undefined ? props.projectId : scope
    return initial && projects.some((p) => p.id === initial) ? initial : ''
  })
  const [instructions, setInstructions] = useState(() =>
    props.mode === 'edit'
      ? stripSkillsBlock(props.agent.instructions)
      : (props.tpl?.instructions ?? ''),
  )
  const [skills, setSkills] = useState<string[]>(() =>
    (props.mode === 'edit' ? props.persona.skills : (props.tpl?.skills ?? [])).slice(0, MAX_SKILLS),
  )
  const [skillDraft, setSkillDraft] = useState('')
  const [avatar, setAvatar] = useState(() =>
    props.mode === 'edit'
      ? { ...props.persona.avatar }
      : props.tpl
        ? { ...props.tpl.avatar }
        : { shape: 1, color: 1 },
  )
  const [expr, setExpr] = useState<BotExpr>(() =>
    props.mode === 'edit' ? props.persona.expr : 'feliz',
  )
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const editProjects = (appState?.projects ?? []).filter((p) => !p.archived)
  const [leaderProjectId, setLeaderProjectId] = useState<string>(() => {
    if (scope && editProjects.some((p) => p.id === scope)) return scope
    return editProjects[0]?.id ?? ''
  })
  const [leaderConfirm, setLeaderConfirm] = useState<{ currentName: string } | null>(null)
  const leaderProject = leaderProjectId ? editProjects.find((p) => p.id === leaderProjectId) ?? null : null
  const leaderTeam = resolveTeam(leaderProject?.team ?? null, appState?.personalTeam ?? null).team
  const isLeaderHere = props.mode === 'edit' && isTeamLeader(leaderTeam, props.agent.id)

  const saveLeaderTeam = async (next: TeamConfig) => {
    setBusy(true)
    setErr(null)
    const res = leaderProject
      ? await command('project.team', { projectId: leaderProject.id, team: next })
      : await command('team.update', { team: next.members.length > 0 ? next : null })
    setBusy(false)
    if (!res?.ok) setErr(res?.code ?? 'offline')
  }

  const toggleLeader = () => {
    if (props.mode !== 'edit' || busy) return
    if (isLeaderHere) {
      void saveLeaderTeam(unsetTeamLeader(leaderTeam, { agentId: props.agent.id }))
      return
    }
    const curLeader = getTeamLeaderMember(leaderTeam)
    if (curLeader && curLeader.agentId !== props.agent.id) {
      const curAgent = appState?.agents.find((a) => a.id === curLeader.agentId)
      const currentName = curLeader.name?.trim() || curAgent?.name || curLeader.agentId
      setLeaderConfirm({ currentName })
      return
    }
    void saveLeaderTeam(setTeamLeader(leaderTeam, { agentId: props.agent.id, name: name.trim() || props.agent.name }))
  }

  useEffect(() => {
    const d = dialogRef.current
    if (!d) return
    if (!d.open) d.showModal()
    d.querySelector<HTMLInputElement>("input")?.focus()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const readyIds = providers.map((p) => p.id)
  const aiOptions: ProviderId[] = props.mode === 'edit' && props.agent.provider && !readyIds.includes(props.agent.provider)
    ? [props.agent.provider, ...readyIds]
    : readyIds
  const selectedProject = projectId && projects.some((p) => p.id === projectId) ? projectId : ''

  const fallbackName = props.mode === 'edit'
    ? props.agent.name
    : (props.tpl?.name ?? t('bots.untitled'))
  const templateRole = props.mode === 'edit'
    ? botTemplate(t, props.persona.template)?.role
    : props.tpl?.role
  const fallbackRole = templateRole ?? t('bots.defaultRole')

  /** The list with the skill still in the field, which a save without Enter must not lose. */
  const withDraft = (): string[] => {
    const next = skillDraft.trim().slice(0, MAX_SKILL_CHARS).trim()
    const key = next.toLocaleLowerCase()
    return !next || skills.length >= MAX_SKILLS || skills.some((x) => x.toLocaleLowerCase() === key) ? skills : [...skills, next]
  }
  const addSkill = () => {
    if (skillDraft.trim() && skills.length >= MAX_SKILLS) return
    setSkills(withDraft())
    setSkillDraft('')
  }

  const onDialogClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      props.onCancel()
    }
  }

  const [made] = useState(() => ({ agentId: crypto.randomUUID(), conversationId: crypto.randomUUID() })) // Criar again finishes this one
  const submit = async () => {
    const trimmedName = name.trim()
    if (!trimmedName || busy) return
    const trimmedRole = role.trim()
    const trimmedDesc = description.trim()
    const skills = withDraft()

    if (props.mode === 'edit') {
      setBusy(true)
      setErr(null)
      const oldPersona = parseRawPersona(props.agent.persona)
      const nextPersona: Record<string, unknown> = {
        ...props.persona,
        ...oldPersona,
        avatar,
        expr,
        skills,
      }
      if (trimmedRole) nextPersona.role = trimmedRole
      else delete nextPersona.role
      if (trimmedDesc) nextPersona.description = trimmedDesc
      else delete nextPersona.description

      const res = await command('agent.update', {
        agentId: props.agent.id,
        name: trimmedName,
        ...(provider !== props.agent.provider ? { provider } : {}),
        instructions: buildInstructions(instructions, skills, SKILLS_BLOCK.exec(props.agent.instructions)?.[1] ?? t('bots.skillsHeader')),
        persona: JSON.stringify(nextPersona),
      })
      setBusy(false)
      if (!res?.ok) {
        setErr(res?.code ?? 'offline')
        return
      }
      props.onCancel()
      return
    }

    setBusy(true)
    setErr(null)
    const { agentId, conversationId } = made
    const personaObj: Record<string, unknown> = {
      template: props.tpl?.id ?? '',
      avatar,
      expr,
      skills,
      ...(trimmedRole ? { role: trimmedRole } : {}),
      ...(trimmedDesc ? { description: trimmedDesc } : {}),
    }
    const agentRes = await make('agent', {
      agentId,
      name: trimmedName,
      provider,
      instructions: buildInstructions(instructions, skills, t('bots.skillsHeader')),
      persona: JSON.stringify(personaObj),
    })
    if (!agentRes?.ok) {
      setBusy(false)
      setErr(agentRes?.code ?? 'offline')
      return
    }
    if (selectedProject) {
      const proj = projects.find((p) => p.id === selectedProject)
      const resolved = resolveTeam(proj?.team ?? null, appState?.personalTeam ?? null).team
      if (!resolved.members.some((m) => m.agentId === agentId)) {
        const nextTeam: TeamConfig = {
          ...resolved,
          members: [
            ...resolved.members,
            {
              agentId,
              name: trimmedName,
              provider: provider || null,
              model: null,
              level: null,
              ...(trimmedRole ? { role: trimmedRole } : {}),
            },
          ],
        }
        const joined = await command('project.team', { projectId: selectedProject, team: nextTeam })
        if (!joined?.ok) failed(joined)
      }
    }
    const convRes = await makeChat({
      conversationId,
      agentId,
      title: trimmedName,
      ...(selectedProject ? { projectId: selectedProject } : {}),
    })
    setBusy(false)
    if (!convRes?.ok) {
      setErr(convRes?.code ?? 'offline')
      return
    }
    if (props.onCreated) return props.onCreated(agentId)
    setScope(selectedProject || null)
    location.hash = `#/c/${encodeURIComponent(conversationId)}`
  }

  return (
    <dialog
      ref={dialogRef}
      className="bot-dialog"
      data-testid="bot-form"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) props.onCancel()
      }}
      onClick={onDialogClick}
    >
      <form className="bot-dialog-form" onSubmit={(e: FormEvent) => (e.preventDefault(), void once('bot', submit))}>
        <div className="bot-dialog-scroll">
          <header className="bot-creator-head">
            <h2 id={titleId} className="bot-creator-name">{name.trim() || fallbackName}</h2>
            <p className="bot-creator-role">{role.trim() || fallbackRole}</p>
          </header>

          <div className="bot-stage">
            <div className="bot-stage-hero">
              <BotAvatar shape={avatar.shape} color={avatar.color} size={128} expr={expr} hat={isLeaderHere} />
            </div>
            <div className="bot-exprs" data-testid="bot-exprs" role="group" aria-label={t('bots.expression')}>
              {BOT_EXPRS.map((ex, i) => {
                const angle = (i / BOT_EXPRS.length) * 360 - 90
                const label = t(EXPR_KEYS[ex])
                return (
                  <button
                    key={ex}
                    type="button"
                    className="bot-expr-btn"
                    aria-pressed={expr === ex}
                    aria-label={label}
                    title={label}
                    style={{ transform: `rotate(${angle}deg) translate(var(--ring-r)) rotate(${-angle}deg)` }}
                    onClick={() => setExpr(ex)}
                  >
                    <BotAvatar shape={avatar.shape} color={avatar.color} size={44} expr={ex} />
                  </button>
                )
              })}
            </div>
          </div>

          <div className="bot-shapes" data-testid="bot-shapes" role="group" aria-label={t('bots.shape')}>
            {BOT_SHAPES.map((shapeName, i) => {
              const shapeKey = SHAPE_KEYS[shapeName]
              const label = shapeKey ? t(shapeKey) : shapeName
              return (
                <button
                  key={shapeName}
                  type="button"
                  className="bot-shape-btn"
                  aria-pressed={avatar.shape === i + 1}
                  aria-label={label}
                  title={label}
                  onClick={() => setAvatar((a) => ({ ...a, shape: i + 1 }))}
                >
                  <BotAvatar shape={i + 1} color={avatar.color} size={40} expr={expr} />
                </button>
              )
            })}
          </div>

          <div className="bot-colors" data-testid="bot-colors" role="group" aria-label={t('bots.color')}>
            {BOT_COLORS.map((c, i) => {
              const colorKey = COLOR_KEYS[c.id]
              const label = colorKey ? t(colorKey) : c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  className="bot-color"
                  aria-pressed={avatar.color === i + 1}
                  aria-label={label}
                  title={label}
                  style={{ background: colorSphereBg(c) }}
                  onClick={() => setAvatar((a) => ({ ...a, color: i + 1 }))}
                />
              )
            })}
          </div>

          <div className="bot-fields-card">
            <div className="bot-field-row">
              <label className="bot-field-label" htmlFor={nameId}>{t('bots.name')}</label>
              <input
                id={nameId}
                type="text"
                className="bot-input"
                required
                placeholder={t('bots.namePh')}
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>

            <div className="bot-field-row">
              <label className="bot-field-label" htmlFor={roleId}>{t('bots.role')}</label>
              <input
                id={roleId}
                type="text"
                className="bot-input"
                maxLength={80}
                placeholder={t('bots.rolePh')}
                value={role}
                onChange={(e) => setRole(e.target.value)}
              />
            </div>

            <div className="bot-field-row">
              <label className="bot-field-label" htmlFor={descId}>{t('bots.description')}</label>
              <textarea
                id={descId}
                className="bot-input bot-input-area"
                rows={2}
                maxLength={400}
                placeholder={t('bots.descPh')}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>

            <div className="bot-field-row">
              <label className="bot-field-label" htmlFor={aiSelectId}>{t('bots.aiField')}</label>
              <select
                id={aiSelectId}
                className="bot-input bot-input-select"
                data-testid="bot-ai"
                aria-label={t('bots.aiField')}
                value={provider}
                onChange={(e) => setProvider(e.target.value as ProviderId | '')}
              >
                <option value="">{t('bots.aiUnset')}</option>
                {aiOptions.map((pid) => (
                  <option key={pid} value={pid}>
                    {PROVIDER_NAMES[pid]}
                  </option>
                ))}
              </select>
            </div>

            {props.mode === 'create' && (
              <div className="bot-field-row">
                <label className="bot-field-label" htmlFor={projectSelectId}>{t('rt.project')}</label>
                <select
                  id={projectSelectId}
                  className="bot-input bot-input-select"
                  aria-label={t('rt.project')}
                  value={selectedProject}
                  onChange={(e) => setProjectId(e.target.value)}
                >
                  <option value="">{t('side.noProject')}</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="bot-field-row">
              <label className="bot-field-label" htmlFor={skillInputId}>{t('bots.skills')}</label>
              <div className="bot-skills-editor" data-testid="bot-skills">
                {skills.length > 0 && (
                  <div className="bot-skills">
                    {skills.map((skill, i) => (
                      <span key={`${skill}-${i}`} className="bot-skill">
                        {skill}
                        <button
                          type="button"
                          className="bot-skill-rm"
                          aria-label={`${t('common.remove')} ${skill}`}
                          onClick={() => setSkills((prev) => prev.filter((_, idx) => idx !== i))}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                )}
                <input
                  id={skillInputId}
                  type="text"
                  className="bot-input bot-skill-input"
                  data-testid="bot-skill-input"
                  maxLength={MAX_SKILL_CHARS}
                  placeholder={t('bots.addSkill')}
                  value={skillDraft}
                  onChange={(e) => setSkillDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      addSkill()
                    }
                  }}
                />
              </div>
            </div>

            <div className="bot-field-row">
              <label className="bot-field-label" htmlFor={instrId}>{t('bots.instructions')}</label>
              <textarea
                id={instrId}
                className="bot-input bot-input-area bot-input-instr"
                rows={4}
                placeholder={t('bots.instructionsPh')}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
              />
            </div>

            {props.mode === 'edit' && (
              <div className="bot-field-row bot-leader-row">
                <div className="bot-leader-copy">
                  <span className="bot-field-label">{t('bots.leaderProject')}</span>
                  <span className="muted bot-leader-hint">{t('bots.leaderHint')}</span>
                  {editProjects.length > 1 && (
                    <select
                      className="bot-input bot-input-select"
                      data-testid="bot-leader-project"
                      aria-label={t('rt.project')}
                      value={leaderProjectId}
                      onChange={(e) => setLeaderProjectId(e.target.value)}
                    >
                      {editProjects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  )}
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={isLeaderHere}
                  aria-label={t('bots.leaderProject')}
                  className="switch"
                  data-testid="bot-leader-switch"
                  disabled={busy}
                  onClick={toggleLeader}
                >
                  <span className="switch-thumb" />
                </button>
              </div>
            )}

            {props.mode === 'edit' && <BotMemorySection agentId={props.agent.id} />}
          </div>

          {props.mode === 'create' && !providers.length && (
            <p className="muted bot-no-provider">{t('bots.noProvider')}</p>
          )}
        </div>

        {err && <p className="pop-error bot-dialog-err" role="alert">{t(errorKey(err))}</p>}

        <footer className="bot-dialog-foot">
          <button className="btn ghost" type="button" disabled={busy} onClick={props.onCancel}>
            {t('common.cancel')}
          </button>
          {props.mode === 'edit' ? (
            <button
              className="btn primary"
              type="submit"
              data-testid="bot-save"
              disabled={busy || !name.trim()}
            >
              {t('bots.save')}
            </button>
          ) : (
            <button
              className="btn primary"
              type="submit"
              data-testid="bot-create"
              disabled={busy || !name.trim()}
            >
              {t('bots.create')}
            </button>
          )}
        </footer>
      </form>
      {leaderConfirm && props.mode === 'edit' && (
        <ConfirmDialog
          testid="confirm-leader"
          title={t('teamPage.confirmLeaderTitle')}
          body={t('teamPage.confirmLeaderBody', { next: name.trim() || props.agent.name, current: leaderConfirm.currentName })}
          confirm={t('teamPage.confirmLeaderDo')}
          onClose={() => setLeaderConfirm(null)}
          onConfirm={() => saveLeaderTeam(setTeamLeader(leaderTeam, { agentId: props.agent.id, name: name.trim() || props.agent.name }))}
        />
      )}
    </dialog>
  )
}

function BotMemorySection({ agentId }: { agentId: string }) {
  const t = useT()
  const { facts, reload } = useMemoryFacts(agentId)
  const [removingId, setRemovingId] = useState<number | null>(null)
  const [err, setErr] = useState<string | null>(null)

  const remove = async (id: number) => {
    if (removingId !== null) return
    setRemovingId(id)
    setErr(null)
    const r = await postJson<{ ok: boolean }>('/api/memory/remove', { id })
    if (r.code) setErr(r.code)
    else await reload()
    setRemovingId(null)
  }

  return (
    <details className="bot-memory" data-testid="bot-memory">
      <summary className="bot-memory-summary">
        <span>{t('memory.botTitle')}</span>
        <span className="muted">{facts.length}</span>
      </summary>
      <div className="bot-memory-body">
        {err && <p className="pop-error" role="alert">{err}</p>}
        {facts.length > 0 ? (
          facts.map((f) => (
            <div key={f.id} className="bot-memory-item" data-testid="memory-item">
              <span className="bot-memory-text">{f.text}<MemoryScope fact={f} onError={setErr} /></span>
              <button
                type="button"
                className="icon-btn mem-rm"
                aria-label={t('common.remove')}
                title={t('common.remove')}
                disabled={removingId === f.id}
                onClick={() => void remove(f.id)}
              >
                ×
              </button>
            </div>
          ))
        ) : (
          <p className="muted bot-memory-empty">{t('memory.botEmpty')}</p>
        )}
      </div>
    </details>
  )
}

function ChannelForm({
  bots,
  projects,
  personalTeam,
  onCancel,
}: {
  bots: { agent: AgentView; persona: BotPersona }[]
  projects: ProjectView[]
  personalTeam: TeamConfig | null
  onCancel(): void
}) {
  const t = useT()
  const s = useEngineState()
  const scope = useScope()
  const [name, setName] = useState('')
  const initialProject = scope && projects.some((p) => p.id === scope) ? scope : (projects[0]?.id ?? '')
  const teamDefaultsFor = (pid: string): { members: string[]; leader: string; inherited: boolean } => {
    const proj = projects.find((p) => p.id === pid)
    const resolved = resolveTeam(proj?.team ?? null, personalTeam)
    const botIds = new Set(bots.map((b) => b.agent.id))
    const members = resolved.team.members.map((m) => m.agentId).filter((id) => botIds.has(id))
    const leader = resolved.team.leaderId && members.includes(resolved.team.leaderId)
      ? resolved.team.leaderId
      : (members[0] ?? '')
    return { members, leader, inherited: resolved.inherited }
  }
  const [projectId, setProjectId] = useState<string>(initialProject)
  const [checked, setChecked] = useState<string[]>(() => teamDefaultsFor(initialProject).members)
  const [leaderId, setLeaderId] = useState<string>(() => teamDefaultsFor(initialProject).leader)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const chatOnlyProviders = new Set((s?.providers ?? []).filter((p) => p.caps.chatOnly).map((p) => p.id))
  const isChatOnly = (agent: AgentView) => !!agent.provider && chatOnlyProviders.has(agent.provider)
  const selectedProject = projectId && projects.some((p) => p.id === projectId) ? projectId : (projects[0]?.id ?? '')
  const teamInfo = teamDefaultsFor(selectedProject)
  const checkedBots = bots.filter((b) => checked.includes(b.agent.id))
  const leaderCandidates = checkedBots.filter((b) => !isChatOnly(b.agent))
  const effectiveLeader = leaderCandidates.some((b) => b.agent.id === leaderId) ? leaderId : (leaderCandidates[0]?.agent.id ?? '')

  const onProjectChange = (nextProjectId: string) => {
    setProjectId(nextProjectId)
    const next = teamDefaultsFor(nextProjectId)
    setChecked(next.members)
    setLeaderId(next.leader)
  }

  const toggleBot = (id: string) => {
    setChecked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const cleanName = name.trim().replace(/^#+\s*/, '')
  const canSubmit = !busy && cleanName.length > 0 && selectedProject.length > 0 && checkedBots.length >= 2 && effectiveLeader.length > 0

  const made = useRef({ leader: crypto.randomUUID(), members: new Map<string, string>() }) // chats a failed try already created
  const submit = async () => {
    if (!canSubmit) return
    setBusy(true)
    setErr(null)
    const leaderConvId = made.current.leader
    const memberBots = checkedBots.filter((b) => b.agent.id !== effectiveLeader)
    const memberIds: string[] = []
    for (const { agent } of memberBots) {
      const key = JSON.stringify([selectedProject, cleanName, agent.id])
      const memberConvId = made.current.members.get(key) ?? crypto.randomUUID()
      made.current.members.set(key, memberConvId)
      const res = await makeChat({
        conversationId: memberConvId,
        agentId: agent.id,
        projectId: selectedProject,
        title: `#${cleanName} · ${agent.name}`,
        channel: JSON.stringify({ of: leaderConvId }),
      })
      if (!res?.ok) {
        setBusy(false)
        setErr(res?.code ?? 'offline')
        return
      }
      memberIds.push(memberConvId)
    }
    const leaderRes = await makeChat({
      conversationId: leaderConvId,
      agentId: effectiveLeader,
      projectId: selectedProject,
      title: `# ${cleanName}`,
      channel: JSON.stringify({ name: cleanName, members: memberIds }),
    })
    setBusy(false)
    if (!leaderRes?.ok) {
      setErr(leaderRes?.code ?? 'offline')
      return
    }
    setScope(selectedProject)
    onCancel()
    location.hash = `#/c/${encodeURIComponent(leaderConvId)}`
  }

  return (
    <form
      className="card bot-form ch-form"
      data-testid="channel-form"
      onSubmit={(e: FormEvent) => (e.preventDefault(), void once('channel', submit))}
      onKeyDown={(e) => e.key === 'Escape' && onCancel()}
    >
      <div className="bot-form-row">
        <label className="field">
          <span className="bot-label">{t('ch.name')}</span>
          <input
            type="text"
            autoFocus
            required
            placeholder={t('ch.namePh')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label className="field">
          <span className="bot-label">{t('ch.project')}</span>
          <select
            className="bot-select"
            required
            aria-label={t('ch.project')}
            value={selectedProject}
            onChange={(e) => onProjectChange(e.target.value)}
          >
            {!projects.length && <option value="">{t('ch.noProjects')}</option>}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <fieldset className="field ch-bots-field">
        <legend className="bot-label">{t('ch.bots')}</legend>
        <div className="ch-bots-list">
          {bots.map(({ agent, persona }) => {
            const isChecked = checked.includes(agent.id)
            return (
              <label key={agent.id} className="ch-bot-opt" data-checked={isChecked || undefined}>
                <input
                  type="checkbox"
                  className="check-input"
                  data-testid={`channel-bot-${agent.id}`}
                  checked={isChecked}
                  onChange={() => toggleBot(agent.id)}
                />
                <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={22} expr={persona.expr} hat={isChecked && effectiveLeader === agent.id} />
                <span className="ch-bot-name">{agent.name}</span>
                {isChatOnly(agent) && <span className="muted">({t('ch.consultant')})</span>}
              </label>
            )
          })}
        </div>
        {teamInfo.members.length > 0 && (
          <p className="muted ch-team-hint" data-testid="channel-team-hint">
            {t(teamInfo.inherited ? 'ch.teamPersonal' : 'ch.teamApplied')}
          </p>
        )}
      </fieldset>

      <label className="field">
        <span className="bot-label">{t('ch.leader')}</span>
        <select
          className="bot-select"
          data-testid="channel-leader"
          aria-label={t('ch.leader')}
          value={effectiveLeader}
          disabled={leaderCandidates.length === 0}
          onChange={(e) => setLeaderId(e.target.value)}
        >
          {leaderCandidates.length === 0 ? (
            <option value="">{t('ch.pickBots')}</option>
          ) : (
            leaderCandidates.map(({ agent }) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))
          )}
        </select>
      </label>

      {err && <p className="pop-error" role="alert">{t(errorKey(err))}</p>}

      <footer className="bot-form-foot">
        <button className="btn ghost" type="button" onClick={onCancel}>{t('common.cancel')}</button>
        <button
          className="btn primary"
          type="submit"
          data-testid="channel-create"
          disabled={!canSubmit}
        >
          {t('ch.create')}
        </button>
      </footer>
    </form>
  )
}

/** Saves the bot as a portable JSON file: persona, instructions and provider; never accounts, keys, memory or chats. */
function exportBot(agent: AgentView) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(botExportOf(agent), null, 2)], { type: 'application/json' }))
  const a = Object.assign(document.createElement('a'), { href: url, download: `${agent.name.replace(/[^\p{L}\p{N}_-]+/gu, '-') || 'bot'}.openwizard-bot.json` })
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

async function importBot(file: File, readyIds: readonly ProviderId[]) {
  const bot = parseBotExport(await file.text())
  if (!bot) return toast({ key: 'bots.importBad' })
  const { provider, model } = botImportTarget(bot, readyIds)
  const agentId = crypto.randomUUID()
  const r = await command('agent.create', { agentId, name: bot.name, provider, instructions: bot.instructions,
    ...(model && { model }), persona: JSON.stringify(bot.persona) })
  if (!r?.ok) return failed(r)
  toast({ key: 'bots.imported', vars: { name: bot.name } })
  showBot(agentId)
}
