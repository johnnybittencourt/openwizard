// Dedicated "Equipe" page (#/equipe): org-chart canvas reusing the routines canvas (flow.css), member inspector, and Pessoas lens.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from 'react'
import {
  addTeamEdge,
  channelPeerNodeId,
  childrenOf,
  EMPTY_TEAM,
  isLocalOwner,
  LOCAL_OWNER,
  MAX_TEAM_MEMBERS,
  memberId,
  migrateTeam,
  removeTeamEdge,
  resolveAgentInTeam,
  resolveTeam,
  setTeamLeader,
  MAX_TEAM_NAME,
} from '../../shared/team.js'
import { teamExportOf } from '../../shared/teamExport.js'
import {
  PROVIDERS,
  TEAM_ICONS,
  type AccountView,
  type AgentView,
  type ConversationEntry,
  type Level,
  type ProviderId,
  type ProviderStatus,
  type SharePeopleView,
  type TeamConfig,
  type TeamEdge,
  type TeamIconId,
  type TeamLayout,
  type TeamMember,
} from '../../shared/views.js'
import { Pop } from './App.js'
import { BotAvatar, parsePersona } from './BotAvatar.js'
import { botTemplate } from './botTemplates.js'
import { BRANDS, type BrandId } from './brandIcons.js'
import { ConfirmDialog } from './ConvActionMenu.js'
import { EmptyState } from './EmptyState.js'
import { SelectMenu, type SelectOption } from './SelectMenu.js'
import { buildModelOptions, displayModelName } from './modelOptions.js'
import { aiReady, TeamGallery, TeamSetupDialog, type TeamSetup } from './TeamGallery.js'
import { once } from '../../shared/once.js'
import { command, getJson } from './engine.js'
import { useT } from './i18n.js'
import { BotIcon, PlugIcon, PlusIcon, ProviderMark, TeamIcon, TrashIcon, UsersIcon, WizardMark, XIcon } from './icons.js'
import { memberOwner } from '../../shared/share.js'
import { errorKey, name as providerName } from './status.js'
import { plainAgentOf, setScope, useEngineState, useScope } from './store.js'
import './flow.css'
import './team.css'

const PERSONAL_VALUE = '__personal__'
const LEVELS: readonly Level[] = ['ask', 'edits', 'full']
const ACTIVE_STATES = new Set(['starting', 'running', 'stopping'])

const NODE_W = 248
const NODE_H = 124
const GAP_X = 48
const GAP_Y = 76

type AccessOpt = '' | Level
type OrgStatus = 'working' | 'waiting' | 'idle'
type Pt = { x: number; y: number }

interface ConnectorSummary {
  id: string
  name: string
  brand?: string
  enabled: boolean
  projects: string[] | null
  agents: string[] | null
}

function ownerInitials(owner: string): string {
  const parts = owner.trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return '?'
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase()
  return `${parts[0]![0] ?? ''}${parts.at(-1)![0] ?? ''}`.toUpperCase()
}

function ConnectorIcon({ brand }: { brand?: string }) {
  if (brand && brand in BRANDS) {
    const b = BRANDS[brand as BrandId]
    return (
      <svg width={15} height={15} viewBox="0 0 24 24" aria-hidden="true" style={{ color: b.dark ? 'var(--text)' : b.hex }}>
        <path fill="currentColor" d={b.d} />
      </svg>
    )
  }
  return <PlugIcon size={15} />
}

/** Smooth vertical cubic Bezier from parent bottom-center to child top-center. */
function orgEdgePath(a: Pt, b: Pt): string {
  const x1 = a.x + NODE_W / 2
  const y1 = a.y + NODE_H
  const x2 = b.x + NODE_W / 2
  const y2 = b.y
  const dy = Math.max(36, Math.abs(y2 - y1) * 0.5)
  return `M${x1},${y1} C${x1},${y1 + dy} ${x2},${y2 - dy} ${x2},${y2}`
}

/** Deterministic top-down org-chart layout for nodes without a saved position. */
function autoPositions(members: readonly TeamMember[], edges: readonly TeamEdge[], leaderId: string | null, saved?: TeamLayout): Map<string, Pt> {
  const out = new Map<string, Pt>()
  const ids = members.map(memberId)
  const depth = new Map<string, number>()
  const root = leaderId && ids.includes(leaderId) ? leaderId : (ids[0] ?? null)
  if (root) {
    const queue: string[] = [root]
    depth.set(root, 0)
    while (queue.length > 0) {
      const u = queue.shift()!
      const d = depth.get(u) ?? 0
      for (const e of edges) {
        if (e.from === u && !depth.has(e.to)) {
          depth.set(e.to, d + 1)
          queue.push(e.to)
        }
      }
    }
  }
  for (const id of ids) {
    if (!depth.has(id)) depth.set(id, root && id !== root ? 1 : 0)
  }
  const rows = new Map<number, string[]>()
  for (const id of ids) {
    const d = depth.get(id) ?? 0
    rows.set(d, [...(rows.get(d) ?? []), id])
  }
  for (const [row, list] of rows) {
    const totalW = list.length * NODE_W + Math.max(0, list.length - 1) * GAP_X
    const startX = Math.round(-totalW / 2)
    list.forEach((id, i) => {
      const p = saved?.[id]
      out.set(id, p ? { x: p.x, y: p.y } : { x: startX + i * (NODE_W + GAP_X), y: 40 + row * (NODE_H + GAP_Y) })
    })
  }
  return out
}

export function TeamPage({ initialProjectId }: { initialProjectId?: string }) {
  const t = useT()
  const s = useEngineState()
  const scope = useScope()
  const projects = useMemo(() => (s?.projects ?? []).filter((p) => !p.archived), [s?.projects])

  const [picked, setPicked] = useState<string>(() => initialProjectId || scope || PERSONAL_VALUE)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [lens, setLens] = useState<'graph' | 'people'>('graph')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [connectors, setConnectors] = useState<ConnectorSummary[]>([])
  const [nodeCtx, setNodeCtx] = useState<{ nodeId: string; x: number; y: number } | null>(null)
  const [gallery, setGallery] = useState(false)
  const [setup, setSetup] = useState<TeamSetup | null>(null)
  const [resetAsk, setResetAsk] = useState(false)
  const [leaderConfirm, setLeaderConfirm] = useState<{ nodeId: string; nextName: string; currentName: string } | null>(null)

  useEffect(() => {
    if (!nodeCtx) return
    const close = () => setNodeCtx(null)
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    addEventListener('pointerdown', close)
    addEventListener('keydown', onKey)
    addEventListener('blur', close)
    return () => {
      removeEventListener('pointerdown', close)
      removeEventListener('keydown', onKey)
      removeEventListener('blur', close)
    }
  }, [nodeCtx])

  useEffect(() => {
    if (initialProjectId) {
      setPicked(initialProjectId)
      setSelectedNodeId(null)
    }
  }, [initialProjectId])

  const guest = s?.caller?.guest ?? null
  useEffect(() => {
    if (!s) return // still loading: the project in the address may well exist
    if ((picked !== PERSONAL_VALUE || guest) && !projects.some((p) => p.id === picked) && (projects[0] || !guest)) {
      setPicked(projects[0]?.id ?? PERSONAL_VALUE)
    }
  }, [s, picked, projects, guest])

  useEffect(() => {
    let alive = true
    void getJson<{ connectors?: ConnectorSummary[] }>('/api/connectors').then((r) => {
      if (alive && Array.isArray(r.body?.connectors)) setConnectors(r.body.connectors)
    })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    if (!selectedNodeId) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault()
        setSelectedNodeId(null)
      }
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [selectedNodeId])

  const projectId = picked === PERSONAL_VALUE ? null : picked
  const project = projectId ? projects.find((p) => p.id === projectId) ?? null : null

  const activeAgents = useMemo(() => {
    const list = (s?.agents ?? []).filter((a) => !a.archived)
    return [...list].sort((a, b) => {
      const pa = parsePersona(a.persona) ? 1 : 0
      const pb = parsePersona(b.persona) ? 1 : 0
      if (pa !== pb) return pb - pa
      return a.name.localeCompare(b.name)
    })
  }, [s?.agents])

  const agentById = useMemo(() => new Map(activeAgents.map((a) => [a.id, a])), [activeAgents])
  const providerById = useMemo(() => new Map((s?.providers ?? []).map((p) => [p.id, p])), [s?.providers])
  const accountById = useMemo(() => new Map((s?.accounts ?? []).map((a) => [a.id, a])), [s?.accounts])

  const resolved = projectId !== null
    ? resolveTeam(project?.team ?? null, s?.personalTeam ?? null)
    : { team: s?.personalTeam ?? EMPTY_TEAM, inherited: false }

  const graph = useMemo(() => migrateTeam(resolved.team), [resolved.team])

  const visibleMembers = useMemo(
    () => graph.members.filter((m) => agentById.has(m.agentId)),
    [graph.members, agentById],
  )
  const visibleIds = useMemo(() => new Set(visibleMembers.map(memberId)), [visibleMembers])
  const visibleEdges = useMemo(
    () => (graph.edges ?? []).filter((e) => visibleIds.has(e.from) && visibleIds.has(e.to)),
    [graph.edges, visibleIds],
  )
  const currentLeaderId = graph.leaderId && visibleIds.has(graph.leaderId) ? graph.leaderId : null

  const atLimit = visibleMembers.length >= MAX_TEAM_MEMBERS

  const enabledProviders = useMemo(() => {
    return PROVIDERS.filter((pid) => {
      const st = providerById.get(pid)
      return st && st.enabled !== false && (st.found || pid === 'openai')
    })
  }, [providerById])

  const bots = useMemo(
    () => activeAgents.filter((a) => !!parsePersona(a.persona)
      && (a.peer || ((!a.provider || providerById.get(a.provider)?.enabled !== false) && (!a.accountId || accountById.get(a.accountId)?.enabled !== false)))),
    [activeAgents, providerById, accountById],
  )

  const projectConvs = useMemo(
    () => (s?.conversations ?? []).filter((c) => !c.archived && !c.deleted && c.projectId === projectId),
    [s?.conversations, projectId],
  )

  const activeConnectors = useMemo(() => {
    return connectors.filter((c) => {
      if (!c.enabled) return false
      if (c.projects === null) return true
      return projectId !== null && c.projects.includes(projectId)
    })
  }, [connectors, projectId])

  const save = async (next: TeamConfig | null): Promise<string | null> => {
    if (busy) return 'busy'
    setBusy(true)
    setErr(null)
    const r = projectId !== null
      ? await command('project.team', { projectId, team: next })
      : await command('team.update', { team: next && next.members.length > 0 ? next : null })
    setBusy(false)
    const code = r?.ok ? null : r?.code ?? 'offline'
    setErr(code)
    return code
  }

  const commitGraph = (
    nextMembers: TeamMember[],
    nextLeader: string | null,
    nextEdges: TeamEdge[],
    nextLayout?: TeamLayout,
    identity: Pick<TeamConfig, 'name' | 'icon'> = graph,
  ) => {
    const clean = nextMembers
      .map((m): TeamMember => ({
        id: memberId(m),
        agentId: m.agentId,
        ...(m.name ? { name: m.name } : {}),
        ...(m.provider ? { provider: m.provider } : {}),
        ...(m.accountId ? { accountId: m.accountId } : {}),
        model: m.model ?? null,
        level: m.level ?? null,
        ...(m.role ? { role: m.role } : {}),
        owner: agentById.get(m.agentId)?.peer ? memberOwner(agentById.get(m.agentId)?.peer) : (m.owner ?? LOCAL_OWNER),
      }))
    const validIds = new Set(clean.map(memberId))
    const leaderId = nextLeader && validIds.has(nextLeader) ? nextLeader : null
    const edges = nextEdges.filter((e) => validIds.has(e.from) && validIds.has(e.to) && e.from !== e.to)
    const rawLayout = nextLayout ?? graph.layout
    const layout: TeamLayout | undefined = rawLayout
      ? Object.fromEntries(Object.entries(rawLayout).filter(([k]) => validIds.has(k)))
      : undefined
    void save({ leaderId, members: clean, edges, ...(layout ? { layout } : {}),
      ...(identity.name && { name: identity.name }), ...(identity.icon && { icon: identity.icon }) })
  }

  const nextNodeId = () => `m-${crypto.randomUUID().slice(0, 8)}`

  const addBotMember = (agent: AgentView) => {
    if (atLimit) return
    const id = visibleIds.has(agent.id) ? nextNodeId() : agent.id
    const sameCount = visibleMembers.filter((m) => m.agentId === agent.id).length
    const name = sameCount > 0 ? `${agent.name} ${sameCount + 1}` : undefined
    const nextMember: TeamMember = {
      id,
      agentId: agent.id,
      ...(name ? { name } : {}),
      model: null,
      level: null,
      owner: memberOwner(agent.peer),
    }
    const nextMembers = [...visibleMembers, nextMember]
    const nextLeader = currentLeaderId ?? id
    const nextEdges = currentLeaderId ? [...visibleEdges, { from: currentLeaderId, to: id }] : visibleEdges
    commitGraph(nextMembers, nextLeader, nextEdges)
    setGallery(false)
    setSelectedNodeId(id)
  }

  const addProviderMember = async (provider: ProviderId, accountId: string | null, model: string | null) => {
    if (atLimit) return
    const base = await plainAgentOf(provider)
    if ('code' in base) return setErr(base.code)
    const id = nextNodeId()
    const baseLabel = providerName(provider)
    const sameCount = visibleMembers.filter((m) => (m.provider ?? agentById.get(m.agentId)?.provider) === provider).length
    const name = sameCount > 0 ? `${baseLabel} ${sameCount + 1}` : baseLabel
    const nextMember: TeamMember = {
      id,
      agentId: base.id,
      name,
      provider,
      ...(accountId ? { accountId } : {}),
      model: model || null,
      level: null,
      owner: LOCAL_OWNER,
    }
    const nextMembers = [...visibleMembers, nextMember]
    const nextLeader = currentLeaderId ?? id
    const nextEdges = currentLeaderId ? [...visibleEdges, { from: currentLeaderId, to: id }] : visibleEdges
    commitGraph(nextMembers, nextLeader, nextEdges)
    setGallery(false)
    setSelectedNodeId(id)
  }

  const removeMember = (nodeId: string) => {
    const nextMembers = visibleMembers.filter((m) => memberId(m) !== nodeId)
    const nextLeader = currentLeaderId === nodeId ? (nextMembers[0] ? memberId(nextMembers[0]) : null) : currentLeaderId
    if (nextLeader && nextLeader !== currentLeaderId) makeLeader(nextLeader, nextMembers)
    else commitGraph(nextMembers, nextLeader, visibleEdges)
    if (selectedNodeId === nodeId) setSelectedNodeId(null)
  }

  /** The new leader takes over the old one's links (commitGraph drops the ones of a member that left). */
  const makeLeader = (nodeId: string, members = visibleMembers) => {
    const next = setTeamLeader({ leaderId: currentLeaderId, members: visibleMembers, edges: visibleEdges, layout: graph.layout },
      { nodeId, agentId: visibleMembers.find((m) => memberId(m) === nodeId)!.agentId })
    commitGraph(members, nodeId, next.edges ?? [], next.layout)
  }

  const setLeader = (nodeId: string) => {
    if (currentLeaderId === nodeId) return
    const nextMember = visibleMembers.find((m) => memberId(m) === nodeId)
    const nextAgent = nextMember ? agentById.get(nextMember.agentId) : undefined
    if (currentLeaderId && nextMember && nextAgent) {
      const curMember = visibleMembers.find((m) => memberId(m) === currentLeaderId)
      const curAgent = curMember ? agentById.get(curMember.agentId) : undefined
      if (curMember && curAgent) {
        setLeaderConfirm({
          nodeId,
          nextName: memberDisplayName(nextMember, nextAgent),
          currentName: memberDisplayName(curMember, curAgent),
        })
        return
      }
    }
    makeLeader(nodeId)
  }

  const unsetLeader = (nodeId: string) => {
    if (currentLeaderId !== nodeId) return
    commitGraph(visibleMembers, null, visibleEdges)
  }

  const patchMember = (nodeId: string, patch: Partial<TeamMember>) => {
    const nextMembers = visibleMembers.map((m) => (memberId(m) === nodeId ? { ...m, ...patch } : m))
    commitGraph(nextMembers, currentLeaderId, visibleEdges)
  }

  const connectEdge = (from: string, to: string) => {
    const updated = addTeamEdge({ leaderId: currentLeaderId, members: visibleMembers, edges: visibleEdges, layout: graph.layout }, from, to)
    if (!updated) {
      setErr('team_cycle')
      return
    }
    setErr(null)
    commitGraph(updated.members, updated.leaderId, updated.edges ?? [], updated.layout)
  }

  const disconnectEdge = (from: string, to: string) => {
    const updated = removeTeamEdge({ leaderId: currentLeaderId, members: visibleMembers, edges: visibleEdges, layout: graph.layout }, from, to)
    setErr(null)
    commitGraph(updated.members, updated.leaderId, updated.edges ?? [], updated.layout)
  }

  const moveNode = (nodeId: string, p: Pt) => {
    commitGraph(visibleMembers, currentLeaderId, visibleEdges, { ...(graph.layout ?? {}), [nodeId]: p })
  }

  const showLens = (next: 'graph' | 'people') => {
    setLens(next)
    setGallery(false)
  }

  const leaderMember = currentLeaderId ? visibleMembers.find((m) => memberId(m) === currentLeaderId) ?? null : null

  const talkToLeader = async (leader: TeamMember) => {
    const conversationId = crypto.randomUUID()
    const r = await command('conversation.create', { conversationId, agentId: leader.agentId, ...(projectId ? { projectId } : {}),
      channel: JSON.stringify({ node: memberId(leader) }) })
    if (!r?.ok) return setErr(r?.code ?? 'offline')
    setScope(projectId)
    location.hash = `#/c/${encodeURIComponent(conversationId)}`
  }

  /** Saves the team as a portable file, like a bot's: never accounts, keys, memory or chats. */
  const exportTeam = () => {
    const team = teamExportOf(graph, s?.agents ?? [], project?.name ?? t('teams.unnamed'))
    const url = URL.createObjectURL(new Blob([JSON.stringify(team, null, 2)], { type: 'application/json' }))
    Object.assign(document.createElement('a'), { href: url, download: `${team.name.replace(/[^\p{L}\p{N}_-]+/gu, '-') || 'team'}.openwizard-team.json` }).click()
    setTimeout(() => URL.revokeObjectURL(url), 0)
  }

  const pickerOptions: SelectOption[] = useMemo(() => [
    ...projects.map((p): SelectOption => ({ value: p.id, label: p.name })),
    ...(guest ? [] : [{ value: PERSONAL_VALUE, label: t('teamPage.personal') }]),
  ], [projects, t, guest])

  const guests = useMemo(
    () => (s?.sharing?.people ?? []).filter((p) => p.kind === 'project' && p.targetId === projectId),
    [s?.sharing, projectId],
  )

  const selectedMember = selectedNodeId ? visibleMembers.find((m) => memberId(m) === selectedNodeId) ?? null : null
  const selectedAgent = selectedMember ? agentById.get(selectedMember.agentId) ?? null : null

  const statusOf = (nodeId: string): OrgStatus => {
    const convs = projectConvs.filter((c) => channelPeerNodeId(c, graph) === nodeId)
    if (convs.some((c) => c.pendingAttention > 0)) return 'waiting'
    if (convs.some((c) => c.activeTurn && ACTIVE_STATES.has(c.activeTurn.state))) return 'working'
    return 'idle'
  }

  const memberDisplayName = (m: TeamMember, agent: AgentView): string => m.name?.trim() || agent.name
  const memberProvider = (m: TeamMember, agent: AgentView): ProviderId | '' => m.provider ?? agent.provider
  const leaderReady = (m: TeamMember): boolean => {
    const agent = agentById.get(m.agentId)!
    const ai = resolveAgentInTeam(agent, projectId, project?.team ?? null, s?.personalTeam ?? null, null, null, memberId(m))
    return !!agent.peer || aiReady(ai, s?.providers ?? [], s?.accounts ?? [])
  }
  const memberModelLabel = (m: TeamMember, agent: AgentView): string => {
    const prov = memberProvider(m, agent)
    if (!prov) return t('bots.aiUnset')
    const providerStatus = providerById.get(prov)
    const accId = m.accountId ?? agent.accountId
    const isOff = !agent.peer && (accId ? accountById.get(accId)?.enabled === false : providerStatus?.enabled === false)
    if (isOff) return t('join.app.aisOff')
    const raw = resolveAgentInTeam(agent, projectId, project?.team ?? null, s?.personalTeam ?? null, null, null, memberId(m)).model
      || (prov === 'claude' ? 'sonnet' : '')
    return displayModelName(prov, raw, providerName(prov), providerStatus?.models)
  }

  const addButton = !atLimit && (enabledProviders.length > 0 || bots.length > 0) ? (
    <Pop
      className={`btn ${visibleMembers.length ? '' : 'primary '}team-add-primary`}
      testid="team-add"
      label={t('teamPage.addMember')}
      align="right"
      width={300}
      disabled={busy}
      button={
        <>
          <PlusIcon size={14} />
          <span>{t('teamPage.addMember')}</span>
        </>
      }
    >
      {(close) => (
        <AddMemberMenu
          providers={enabledProviders}
          providerById={providerById}
          accounts={s?.accounts ?? []}
          bots={bots}
          onAddProvider={(prov, acc, mod) => {
            void addProviderMember(prov, acc, mod)
            close()
          }}
          onAddBot={(agent) => {
            addBotMember(agent)
            close()
          }}
        />
      )}
    </Pop>
  ) : null

  return (
    <div className="body team-page" data-testid="team-page">
      <div className="team-bar">
        <div className="team-bar-left">
          <SelectMenu
            value={picked}
            options={pickerOptions}
            onChange={(v) => {
              setPicked(v)
              setSelectedNodeId(null)
              setGallery(false)
            }}
            label={t('teamPage.projectPicker')}
            testid="team-project-picker"
            className="team-picker"
            width={240}
          />
          {projectId !== null && (
            <span className="set-chip team-status-chip" data-testid="team-status" data-inherited={resolved.inherited || undefined}>
              {resolved.inherited ? t('sp.team.inherited') : t('sp.team.custom')}
            </span>
          )}
          {projectId !== null && !resolved.inherited && !guest && (
            <button
              type="button"
              className="btn team-reset-btn"
              data-testid="team-reset"
              disabled={busy}
              onClick={() => setResetAsk(true)}
            >
              {t('sp.team.usePersonal')}
            </button>
          )}
          {projectId !== null && !guest && (!s?.caller || s.caller.role === 'owner') && (
            <a className="btn team-share-btn" data-testid="team-share" href="#/configuracoes/compartilhar">
              <UsersIcon size={14} />
              <span>{guests.length ? t('share.withN', { n: guests.length }) : t('share.action')}</span>
            </a>
          )}
        </div>

        <div className="team-bar-right">
          <div className="team-metrics" aria-label={t('teamPage.title')}>
            <span className="team-metric" data-testid="team-metric-agents">
              {t('teamPage.agents', { n: visibleMembers.length })}
            </span>
            <span className="team-metric" data-testid="team-metric-tools">
              {t('teamPage.tools', { n: activeConnectors.length })}
            </span>
          </div>

          <div className="seg team-lens-seg" role="group" aria-label={t('teamPage.title')}>
            <button type="button" className="seg-opt" data-testid="team-lens-graph" aria-pressed={lens === 'graph'} onClick={() => showLens('graph')}>
              {t('teamPage.viewGraph')}
            </button>
            <button type="button" className="seg-opt" data-testid="team-lens-people" aria-pressed={lens === 'people'} onClick={() => showLens('people')}>
              {t('teamPage.viewPeople')}
            </button>
          </div>

          {addButton}
        </div>
      </div>

      {visibleMembers.length > 0 && !guest && (
        <TeamHead
          key={picked}
          name={graph.name ?? ''}
          icon={graph.icon}
          busy={busy}
          galleryOpen={gallery}
          leaderUnset={!!leaderMember && !leaderReady(leaderMember)}
          onIdentity={(patch) => commitGraph(visibleMembers, currentLeaderId, visibleEdges, undefined, { name: graph.name, icon: graph.icon, ...patch })}
          onGallery={() => setGallery((v) => !v)}
          onExport={exportTeam}
          onTalk={leaderMember ? () => void once('leader-chat', () => talkToLeader(leaderMember)) : null}
          onPickLeaderAi={() => {
            setGallery(false)
            setSelectedNodeId(currentLeaderId)
          }}
        />
      )}

      {err && <p className="pop-error team-page-err" role="alert">{err === 'team_cycle' ? t('teamPage.cycleError') : t(errorKey(err))}</p>}

      <div className="team-workspace" data-editing={selectedMember ? 'true' : undefined}>
        {lens === 'people' && !gallery && (visibleMembers.length > 0 || guests.length > 0) ? (
          <OrgChart
            members={visibleMembers}
            guests={guests}
            me={guest?.name ?? null}
            agentById={agentById}
            leaderId={currentLeaderId}
            selectedId={selectedNodeId}
            statusOf={statusOf}
            nameOf={memberDisplayName}
            modelOf={memberModelLabel}
            toolsOf={(id) => activeConnectors.filter((c) => c.agents === null || c.agents.length === 0 || c.agents.includes(id)).slice(0, 4)}
            onPick={setSelectedNodeId}
            onContext={(e, id) => {
              e.preventDefault()
              setNodeCtx({ nodeId: id, x: e.clientX, y: e.clientY })
            }}
          />
        ) : (
          <div className="team-canvas-wrap" data-testid="team-graph">
            {visibleMembers.length === 0 || gallery ? (
              <div className="team-empty-wrap">
                {visibleMembers.length === 0 && (
                  <EmptyState
                    testid="team-empty"
                    icon={<UsersIcon size={22} />}
                    title={t('sp.team.empty')}
                    hint={projectId !== null ? t('sp.team.emptyProjectHint') : t('sp.team.emptyPersonalHint')}
                    action={addButton ?? <a className="btn primary" href="#/bots">{t('sp.team.goToBots')}</a>}
                  />
                )}
                {!guest && <TeamGallery onPick={setSetup} />}
              </div>
            ) : (
              <TeamCanvas
                members={visibleMembers}
                edges={visibleEdges}
                layout={graph.layout}
                leaderId={currentLeaderId}
                selectedId={selectedNodeId}
                agentById={agentById}
                accountById={accountById}
                statusOf={statusOf}
                nameOf={memberDisplayName}
                providerOf={memberProvider}
                modelOf={memberModelLabel}
                onSelect={setSelectedNodeId}
                onContext={(e, id) => {
                  e.preventDefault()
                  setNodeCtx({ nodeId: id, x: e.clientX, y: e.clientY })
                }}
                onMove={moveNode}
                onConnect={connectEdge}
                onDisconnect={disconnectEdge}
              />
            )}
          </div>
        )}

        {selectedMember && selectedAgent && !gallery && (
          <MemberSheet
            key={`${picked}:${memberId(selectedMember)}`}
            member={selectedMember}
            agent={selectedAgent}
            allMembers={visibleMembers}
            edges={visibleEdges}
            agentById={agentById}
            isLeader={memberId(selectedMember) === currentLeaderId}
            projectId={projectId}
            personalTeam={s?.personalTeam ?? null}
            providers={s?.providers ?? []}
            accounts={s?.accounts ?? []}
            busy={busy}
            onClose={() => setSelectedNodeId(null)}
            onName={(name) => patchMember(memberId(selectedMember), { name: name.trim() || null })}
            onRole={(role) => patchMember(memberId(selectedMember), { role: role.trim() || null })}
            onProvider={(provider) => patchMember(memberId(selectedMember), { provider, accountId: null, model: null })}
            onAccount={(accountId) => patchMember(memberId(selectedMember), { accountId: accountId || null })}
            onModel={(model) => patchMember(memberId(selectedMember), { model: model.trim() || null })}
            onLevel={(level) => patchMember(memberId(selectedMember), { level: level || null })}
            onMakeLeader={() => setLeader(memberId(selectedMember))}
            onUnsetLeader={() => unsetLeader(memberId(selectedMember))}
            onConnect={(toId) => connectEdge(memberId(selectedMember), toId)}
            onDisconnect={(toId) => disconnectEdge(memberId(selectedMember), toId)}
            onRemove={() => removeMember(memberId(selectedMember))}
          />
        )}
      </div>

      {nodeCtx && (() => {
        const isCtxLeader = nodeCtx.nodeId === currentLeaderId
        const left = Math.max(8, Math.min(nodeCtx.x, innerWidth - 220))
        const top = Math.max(8, Math.min(nodeCtx.y, innerHeight - 80))
        return (
          <div
            className="panel-ctx menu"
            role="menu"
            data-testid="team-node-ctx"
            style={{ left, top }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {isCtxLeader ? (
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                data-testid="team-ctx-unset-leader"
                disabled={busy}
                onClick={() => {
                  const id = nodeCtx.nodeId
                  setNodeCtx(null)
                  unsetLeader(id)
                }}
              >
                <span className="menu-label">{t('teamPage.unsetLeader')}</span>
              </button>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                data-testid="team-ctx-make-leader"
                disabled={busy}
                onClick={() => {
                  const id = nodeCtx.nodeId
                  setNodeCtx(null)
                  setLeader(id)
                }}
              >
                <span className="menu-label">{t('teamPage.makeLeader')}</span>
              </button>
            )}
          </div>
        )
      })()}

      {setup && (
        <TeamSetupDialog
          setup={setup}
          target={project?.name ?? t('teamPage.personal')}
          replaces={(projectId !== null ? project?.team?.members.length ?? 0 : visibleMembers.length) > 0}
          inherited={projectId !== null && resolved.inherited && visibleMembers.length > 0}
          onSave={async (next) => {
            const code = await save(next)
            setErr(null) // the dialog says it
            if (!code) {
              setGallery(false)
              setLens('graph')
              setSelectedNodeId(null)
            }
            return code
          }}
          onClose={() => setSetup(null)}
        />
      )}


      {resetAsk && (
        <ConfirmDialog
          testid="confirm-team-reset"
          title={t('teamPage.confirmResetTitle')}
          body={t('teamPage.confirmResetBody')}
          confirm={t('sp.team.usePersonal')}
          onClose={() => setResetAsk(false)}
          onConfirm={async () => void (await save(null))}
        />
      )}
      {leaderConfirm && (
        <ConfirmDialog
          testid="confirm-leader"
          title={t('teamPage.confirmLeaderTitle')}
          body={t('teamPage.confirmLeaderBody', { next: leaderConfirm.nextName, current: leaderConfirm.currentName })}
          confirm={t('teamPage.confirmLeaderDo')}
          onClose={() => setLeaderConfirm(null)}
          onConfirm={() => makeLeader(leaderConfirm.nodeId)}
        />
      )}
    </div>
  )
}

/** Name and icon of the team, and what to do with it. */
function TeamHead({ name, icon, busy, galleryOpen, leaderUnset, onIdentity, onGallery, onExport, onTalk, onPickLeaderAi }: {
  name: string
  icon: TeamIconId | undefined
  busy: boolean
  galleryOpen: boolean
  leaderUnset: boolean
  onIdentity(patch: { name?: string; icon?: TeamIconId }): void
  onGallery(): void
  onExport(): void
  onTalk: (() => void) | null
  onPickLeaderAi(): void
}) {
  const t = useT()
  const [draft, setDraft] = useState(name)
  useEffect(() => setDraft(name), [name])
  const commit = () => {
    if (draft.trim() !== name) onIdentity({ name: draft.trim() })
  }
  return (
    <div className="team-head" data-testid="team-head">
      <div className="team-head-id">
        <Pop className="team-tile team-tile-btn" testid="team-icon" label={t('teams.icon')} align="left" width={212} disabled={busy}
          button={<span data-icon={icon ?? 'team'} className="team-tile-in"><TeamIcon icon={icon} size={20} /></span>}>
          {(close) => (
            <div className="team-icon-grid" role="group" aria-label={t('teams.icon')}>
              {TEAM_ICONS.map((id) => (
                <button key={id} type="button" className="team-icon-opt" data-testid={`team-icon-${id}`} aria-pressed={(icon ?? 'team') === id}
                  aria-label={t(`teams.icon.${id}`)} title={t(`teams.icon.${id}`)}
                  onClick={() => {
                    onIdentity({ icon: id })
                    close()
                  }}>
                  <TeamIcon icon={id} size={18} />
                </button>
              ))}
            </div>
          )}
        </Pop>
        <input className="team-name-input" data-testid="team-name" aria-label={t('teams.nameLabel')} placeholder={t('teams.unnamed')} maxLength={MAX_TEAM_NAME}
          value={draft} readOnly={busy} onChange={(e) => setDraft(e.target.value)} onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }} />
      </div>
      <div className="team-head-acts">
        <button type="button" className="btn" data-testid="team-gallery-open" aria-pressed={galleryOpen} onClick={onGallery}>{t(galleryOpen ? 'teams.back' : 'teams.gallery')}</button>
        <button type="button" className="btn" data-testid="team-export" onClick={onExport}>{t('teams.export')}</button>
        {leaderUnset
          ? <button type="button" className="btn primary" data-testid="team-leader-ai" onClick={onPickLeaderAi}>{t('teams.pickLeaderAi')}</button>
          : onTalk && <button type="button" className="btn primary" data-testid="team-talk" onClick={onTalk}>{t('teams.talk')}</button>}
      </div>
    </div>
  )
}

function AddMemberMenu({
  providers,
  providerById,
  accounts,
  bots,
  onAddProvider,
  onAddBot,
}: {
  providers: readonly ProviderId[]
  providerById: ReadonlyMap<ProviderId, ProviderStatus>
  accounts: readonly AccountView[]
  bots: readonly AgentView[]
  onAddProvider(provider: ProviderId, accountId: string | null, model: string | null): void
  onAddBot(agent: AgentView): void
}) {
  const t = useT()
  const [prov, setProv] = useState<ProviderId>(providers[0] ?? 'claude')
  const [accountId, setAccountId] = useState<string>('')
  const [model, setModel] = useState<string>('')

  const provAccounts = useMemo(
    () => accounts.filter((a) => a.provider === prov && a.enabled !== false),
    [accounts, prov],
  )
  const providerStatus = providerById.get(prov)
  const providerOpts: SelectOption<ProviderId>[] = providers.map((pid) => ({ value: pid, label: providerName(pid) }))
  const accountOpts: SelectOption[] = [
    { value: '', label: t('teamPage.defaultAccount') },
    ...provAccounts.map((a) => ({ value: a.id, label: a.label })),
  ]
  const modelOpts = buildModelOptions(prov, providerStatus, t('mp.defaultShort'), [])

  return (
    <div className="team-add-pop" role="region" aria-label={t('teamPage.addMember')}>
      {providers.length > 0 && (
        <div className="team-add-sec">
          <div className="team-add-head">{t('teamPage.addProviderTitle')}</div>
          <div className="team-add-fields">
            <SelectMenu
              value={prov}
              options={providerOpts}
              onChange={(v) => {
                setProv(v)
                setAccountId('')
                setModel('')
              }}
              label={t('teamPage.sheet.provider')}
              testid="team-add-provider"
              width={260}
            />
            {provAccounts.length > 0 && (
              <SelectMenu
                value={accountId}
                options={accountOpts}
                onChange={setAccountId}
                label={t('teamPage.sheet.account')}
                testid="team-add-account"
                width={260}
              />
            )}
            <SelectMenu
              value={model}
              options={modelOpts}
              onChange={setModel}
              label={t('teamPage.sheet.model')}
              testid="team-add-model"
              width={260}
            />
            <button
              type="button"
              className="btn primary team-add-submit"
              data-testid="team-add-provider-submit"
              onClick={() => onAddProvider(prov, accountId || null, model || null)}
            >
              <PlusIcon size={13} />
              <span>{t('teamPage.addProviderBtn')}</span>
            </button>
          </div>
        </div>
      )}

      {bots.length > 0 && (
        <div className="team-add-sec">
          <div className="team-add-head">{t('teamPage.addBotsTitle')}</div>
          <div className="menu team-add-menu" role="menu">
            {bots.map((agent) => {
              const persona = parsePersona(agent.persona)
              const role = persona
                ? (persona.role || botTemplate(t, persona.template)?.role || t('bots.defaultRole'))
                : providerName(agent.provider)
              return (
                <button
                  key={agent.id}
                  type="button"
                  role="menuitem"
                  className="menu-item team-add-item"
                  data-testid={`team-add-${agent.id}`}
                  onClick={() => onAddBot(agent)}
                >
                  {persona ? (
                    <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={22} expr={persona.expr} />
                  ) : (
                    <span className="team-av-sm" aria-hidden="true">
                      <ProviderMark provider={agent.provider} size={14} />
                    </span>
                  )}
                  <span className="team-add-info">
                    <span className="team-add-name">{agent.name}</span>
                    <span className="team-add-role">{role}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

/** Org-chart canvas reusing flow.css: pan background, drag nodes, wheel zoom, Enquadrar, and port-to-port edge drawing. */
function TeamCanvas({
  members,
  edges,
  layout,
  leaderId,
  selectedId,
  agentById,
  accountById,
  statusOf,
  nameOf,
  providerOf,
  modelOf,
  onSelect,
  onContext,
  onMove,
  onConnect,
  onDisconnect,
}: {
  members: readonly TeamMember[]
  edges: readonly TeamEdge[]
  layout?: TeamLayout
  leaderId: string | null
  selectedId: string | null
  agentById: ReadonlyMap<string, AgentView>
  accountById: ReadonlyMap<string, AccountView>
  statusOf(nodeId: string): OrgStatus
  nameOf(m: TeamMember, agent: AgentView): string
  providerOf(m: TeamMember, agent: AgentView): ProviderId | ''
  modelOf(m: TeamMember, agent: AgentView): string
  onSelect(id: string | null): void
  onContext(e: React.MouseEvent, id: string): void
  onMove(id: string, p: Pt): void
  onConnect(from: string, to: string): void
  onDisconnect(from: string, to: string): void
}) {
  const t = useT()
  const box = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ x: 0, y: 0, k: 1 })
  const drag = useRef<{ id: string | null; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null)
  const [live, setLive] = useState<{ id: string; x: number; y: number } | null>(null)
  const [linkDrag, setLinkDrag] = useState<{ from: string; toX: number; toY: number } | null>(null)

  const positions = useMemo(() => autoPositions(members, edges, leaderId, layout), [members, edges, leaderId, layout])
  const at = (id: string): Pt => (live?.id === id ? { x: live.x, y: live.y } : (positions.get(id) ?? { x: 0, y: 0 }))

  const fit = () => {
    const el = box.current
    if (!el || !members.length) return
    const ps = members.map((m) => at(memberId(m)))
    const x0 = Math.min(...ps.map((p) => p.x))
    const y0 = Math.min(...ps.map((p) => p.y))
    const bw = Math.max(NODE_W, Math.max(...ps.map((p) => p.x)) + NODE_W - x0)
    const bh = Math.max(NODE_H, Math.max(...ps.map((p) => p.y)) + NODE_H - y0)
    const k = Math.max(0.4, Math.min(1, (el.clientWidth - 96) / bw, (el.clientHeight - 96) / bh))
    setView({ k, x: (el.clientWidth - bw * k) / 2 - x0 * k, y: (el.clientHeight - bh * k) / 2 - y0 * k })
  }

  useLayoutEffect(fit, [members.length])

  const toWorld = (clientX: number, clientY: number): Pt => {
    const rect = box.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return { x: (clientX - rect.left - view.x) / view.k, y: (clientY - rect.top - view.y) / view.k }
  }

  const down = (e: RPointerEvent, id: string | null) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const p = id ? at(id) : view
    drag.current = { id, sx: e.clientX, sy: e.clientY, ox: p.x, oy: p.y, moved: false }
    try {
      ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    } catch {}
  }

  const startLink = (e: RPointerEvent, fromId: string) => {
    if (e.button !== 0) return
    e.stopPropagation()
    const w = toWorld(e.clientX, e.clientY)
    setLinkDrag({ from: fromId, toX: w.x, toY: w.y })
  }

  const moveP = (e: RPointerEvent) => {
    if (linkDrag) {
      const w = toWorld(e.clientX, e.clientY)
      setLinkDrag((cur) => (cur ? { ...cur, toX: w.x, toY: w.y } : null))
      return
    }
    const g = drag.current
    if (!g) return
    const dx = e.clientX - g.sx
    const dy = e.clientY - g.sy
    if (Math.abs(dx) + Math.abs(dy) > 3) g.moved = true
    if (g.id) setLive({ id: g.id, x: Math.round(g.ox + dx / view.k), y: Math.round(g.oy + dy / view.k) })
    else setView((v) => ({ ...v, x: g.ox + dx, y: g.oy + dy }))
  }

  const up = (e: RPointerEvent) => {
    if (linkDrag) {
      const target = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-node-id]')
      const toId = target?.dataset.nodeId
      if (toId && toId !== linkDrag.from) onConnect(linkDrag.from, toId)
      setLinkDrag(null)
      return
    }
    const g = drag.current
    drag.current = null
    if (g?.id && g.moved && live) onMove(live.id, { x: live.x, y: live.y })
    else if (g?.id) onSelect(g.id)
    else if (g && !g.moved) onSelect(null)
    setLive(null)
  }

  const wheel = (e: React.WheelEvent) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const k = Math.min(1.6, Math.max(0.4, view.k * (e.deltaY < 0 ? 1.1 : 1 / 1.1)))
    const cx = e.clientX - rect.left
    const cy = e.clientY - rect.top
    setView((v) => ({ k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k }))
  }

  return (
    <div
      ref={box}
      className="flow-canvas team-flow-canvas"
      data-testid="team-canvas"
      onPointerDown={(e) => down(e, null)}
      onPointerMove={moveP}
      onPointerUp={up}
      onWheel={wheel}
      style={{ backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${20 * view.k}px ${20 * view.k}px` }}
    >
      <div className="flow-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        <svg className="flow-edges team-flow-edges" aria-hidden="true">
          {edges.map((e) => {
            const a = at(e.from)
            const b = at(e.to)
            return (
              <path
                key={`${e.from}->${e.to}`}
                className="team-flow-edge"
                data-testid="team-edge"
                data-from={e.from}
                data-to={e.to}
                d={orgEdgePath(a, b)}
                onClick={(ev) => {
                  ev.stopPropagation()
                  onDisconnect(e.from, e.to)
                }}
              />
            )
          })}
          {linkDrag && (
            <path
              className="team-flow-edge"
              data-faint=""
              d={orgEdgePath(at(linkDrag.from), { x: linkDrag.toX - NODE_W / 2, y: linkDrag.toY })}
            />
          )}
        </svg>

        {members.map((m) => {
          const id = memberId(m)
          const agent = agentById.get(m.agentId)
          if (!agent) return null
          const p = at(id)
          const persona = parsePersona(agent.persona)
          const prov = providerOf(m, agent)
          const isLeader = id === leaderId
          const isSelected = id === selectedId
          const st = statusOf(id)
          const accLabel = m.accountId ? accountById.get(m.accountId)?.label : null
          const roleLabel = m.role
            || (persona ? (persona.role || botTemplate(t, persona.template)?.role) : null)
            || (isLeader ? t('teamPage.orchestrator') : (prov ? providerName(prov) : ''))
          const guestOwner = m.owner && !isLocalOwner(m.owner) ? m.owner : null

          return (
            <div
              key={id}
              className="flow-node team-flow-node"
              data-testid="team-node"
              data-node-id={id}
              data-agent-id={m.agentId}
              data-leader={isLeader || undefined}
              data-sel={isSelected || undefined}
              data-status={st}
              style={{ left: p.x, top: p.y, width: NODE_W }}
              onPointerDown={(e) => down(e, id)}
              onContextMenu={(e) => onContext(e, id)}
            >
              <span className="flow-port team-port-in" aria-hidden="true" />
              <div className="flow-node-head">
                {persona ? (
                  <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={22} expr={persona.expr} hat={isLeader} />
                ) : (
                  <ProviderMark provider={prov} size={15} />
                )}
                <span className="team-flow-name">{nameOf(m, agent)}</span>
                {isLeader && <span className="flow-chip" data-state="done">{t('ch.leader')}</span>}
                {guestOwner && (
                  <span className="team-node-owner" data-testid="team-node-owner" title={t('teamPage.ownerBadge', { owner: guestOwner })}>
                    {ownerInitials(guestOwner)}
                  </span>
                )}
              </div>
              <div className="flow-node-body">
                <p className="flow-node-main">{roleLabel}</p>
                <p className="flow-node-sub">
                  {prov ? `${providerName(prov)}${accLabel ? ` · ${accLabel}` : ''} · ` : `${t('bots.aiField')}: `}
                  <span className="rt-node-model">{modelOf(m, agent)}</span>
                </p>
              </div>
              <button
                type="button"
                className="flow-port team-port-out"
                data-testid="team-port-out"
                aria-label={t('teamPage.connectFrom', { name: nameOf(m, agent) })}
                title={t('teamPage.connectHint')}
                onPointerDown={(e) => startLink(e, id)}
              />
            </div>
          )
        })}
      </div>

      <div className="flow-zoom" onPointerDown={(e) => e.stopPropagation()}>
        <button type="button" className="icon-btn" data-testid="team-zoom-in" aria-label={t('teamPage.zoomIn')} onClick={() => setView((v) => ({ ...v, k: Math.min(1.6, v.k * 1.2) }))}>+</button>
        <button type="button" className="icon-btn" data-testid="team-zoom-out" aria-label={t('teamPage.zoomOut')} onClick={() => setView((v) => ({ ...v, k: Math.max(0.4, v.k / 1.2) }))}>−</button>
        <button type="button" className="icon-btn flow-fit" data-testid="team-fit" aria-label={t('flow.fit')} title={t('flow.fit')} onClick={fit}>{t('flow.fitShort')}</button>
      </div>
    </div>
  )
}

function OrgChart({
  members,
  guests,
  me,
  agentById,
  leaderId,
  selectedId,
  statusOf,
  nameOf,
  modelOf,
  toolsOf,
  onPick,
  onContext,
}: {
  members: readonly TeamMember[]
  guests: readonly SharePeopleView[]
  me: string | null
  agentById: ReadonlyMap<string, AgentView>
  leaderId: string | null
  selectedId: string | null
  statusOf(nodeId: string): OrgStatus
  nameOf(m: TeamMember, agent: AgentView): string
  modelOf(m: TeamMember, agent: AgentView): string
  toolsOf(agentId: string): ConnectorSummary[]
  onPick(nodeId: string): void
  onContext(e: React.MouseEvent, nodeId: string): void
}) {
  const t = useT()
  const appState = useEngineState()
  const groups = new Map<string, TeamMember[]>()
  for (const m of members) {
    const key = isLocalOwner(m.owner) ? LOCAL_OWNER : m.owner!
    groups.set(key, [...(groups.get(key) ?? []), m])
  }
  if (!groups.has(LOCAL_OWNER)) groups.set(LOCAL_OWNER, [])
  for (const g of guests) if (!groups.has(g.name)) groups.set(g.name, [])
  const peerOf = new Map(guests.map((g) => [g.name, g.peer]))
  const people = [...groups.entries()].sort(([a], [b]) => (a === LOCAL_OWNER ? -1 : b === LOCAL_OWNER ? 1 : a.localeCompare(b)))
  const guestCount = people.length - 1
  const statuses = members.map((m) => statusOf(memberId(m)))
  const waiting = statuses.filter((st) => st === 'waiting').length
  const working = statuses.filter((st) => st === 'working').length

  return (
    <div className="team-org" data-testid="team-org">
      <div className="team-org-head">
        <span className="team-metric" data-testid="team-org-summary">
          {t('teamPage.org.waiting', { n: waiting })} · {t('teamPage.org.people', { n: people.length })} · {t('teamPage.org.working', { done: working, total: members.length })}
        </span>
      </div>
      <div className="team-org-cols">
        {people.map(([owner, owned]) => {
          const local = owner === LOCAL_OWNER
          const peer = peerOf.get(owner)
          return (
            <div key={owner} className="team-org-col">
              <div className="team-org-person" data-testid="team-org-person" data-guest={!local || undefined}>
                <span className="team-org-avatar" aria-hidden="true">{local ? <WizardMark size={16} /> : ownerInitials(owner)}</span>
                <span className="team-org-person-info">
                  <span className="team-org-person-name">
                    {local ? (me ? t('share.owner') : t('teamPage.you')) : owner === me ? `${owner} (${t('teamPage.you')})` : owner}
                  </span>
                  <span className="team-org-person-role">{local ? t('teamPage.org.projectOwner') : t('teamPage.org.guest')}</span>
                  <span className="team-org-person-meta">
                    {local && guestCount > 0 ? `${t('teamPage.org.leads', { n: guestCount })} · ` : ''}
                    {t('teamPage.org.owns', { n: owned.length })}
                  </span>
                  {peer && (
                    <span className="team-org-peer" data-testid="team-org-peer" data-peer={peer}>
                      {peer === 'offline' ? t('share.peerOffline', { name: owner }) : t(peer === 'online' ? 'share.peer.online' : 'share.peer.none')}
                    </span>
                  )}
                </span>
              </div>
              <ul className="team-org-agents">
                {owned.map((m) => {
                  const id = memberId(m)
                  const agent = agentById.get(m.agentId)
                  if (!agent) return null
                  const prov = m.provider ?? agent.provider
                  const st = statusOf(id)
                  const persona = parsePersona(agent.persona)
                  const isOff = !agent.peer && (agent.accountId
                    ? (appState?.accounts ?? []).find((a) => a.id === agent.accountId)?.enabled === false
                    : (appState?.providers ?? []).find((p) => p.id === prov)?.enabled === false)
                  return (
                    <li key={id} className="team-org-branch" data-status={st} data-off={isOff || undefined}>
                      <button
                        type="button"
                        className="team-org-agent"
                        data-testid="team-org-agent"
                        data-node-id={id}
                        data-agent-id={m.agentId}
                        data-selected={id === selectedId || undefined}
                        data-off={isOff || undefined}
                        onClick={() => onPick(id)}
                        onContextMenu={(e) => onContext(e, id)}
                      >
                        <span className="team-org-agent-top">
                          {persona ? (
                            <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={22} expr={persona.expr} hat={id === leaderId} />
                          ) : (
                            <span className="team-av-sm" aria-hidden="true"><ProviderMark provider={prov} size={14} /></span>
                          )}
                          <span className="team-org-agent-name">{nameOf(m, agent)}</span>
                          <span className="team-org-status" data-status={isOff ? 'off' : st}>{isOff ? t('join.app.aisOff') : t(`teamPage.org.status.${st}`)}</span>
                        </span>
                        <span className="team-org-agent-model">
                          <ProviderMark provider={prov} size={12} />
                          <span>{modelOf(m, agent)}</span>
                        </span>
                        {toolsOf(m.agentId).length > 0 && (
                          <span className="team-org-tools" aria-hidden="true">
                            {toolsOf(m.agentId).map((c) => <ConnectorIcon key={c.id} brand={c.brand} />)}
                          </span>
                        )}
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function MemberSheet({
  member,
  agent,
  allMembers,
  edges,
  agentById,
  isLeader,
  projectId,
  personalTeam,
  providers,
  accounts,
  busy,
  onClose,
  onName,
  onRole,
  onProvider,
  onAccount,
  onModel,
  onLevel,
  onMakeLeader,
  onUnsetLeader,
  onConnect,
  onDisconnect,
  onRemove,
}: {
  member: TeamMember
  agent: AgentView
  allMembers: readonly TeamMember[]
  edges: readonly TeamEdge[]
  agentById: ReadonlyMap<string, AgentView>
  isLeader: boolean
  projectId: string | null
  personalTeam: TeamConfig | null
  providers: readonly ProviderStatus[]
  accounts: readonly AccountView[]
  busy: boolean
  onClose(): void
  onName(name: string): void
  onRole(role: string): void
  onProvider(provider: ProviderId): void
  onAccount(accountId: string): void
  onModel(model: string): void
  onLevel(level: AccessOpt): void
  onMakeLeader(): void
  onUnsetLeader(): void
  onConnect(toId: string): void
  onDisconnect(toId: string): void
  onRemove(): void
}) {
  const t = useT()
  const myId = memberId(member)
  const persona = parsePersona(agent.persona)
  const prov = member.provider ?? agent.provider
  const [nameDraft, setNameDraft] = useState(member.name ?? agent.name)
  const [roleDraft, setRoleDraft] = useState(member.role ?? '')

  useEffect(() => {
    setNameDraft(member.name ?? agent.name)
    setRoleDraft(member.role ?? '')
  }, [member.name, member.role, agent.name])

  const commitName = () => {
    const trimmed = nameDraft.trim()
    if (trimmed !== (member.name ?? agent.name)) onName(trimmed)
  }
  const commitRole = () => {
    const trimmed = roleDraft.trim()
    if (trimmed !== (member.role ?? '')) onRole(trimmed)
  }
  const onEnter = (fn: () => void) => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      fn()
    }
  }

  const providerById = new Map(providers.map((p) => [p.id, p]))
  const providerStatus = prov ? providerById.get(prov) : undefined
  const provAccounts = prov ? accounts.filter((a) => a.provider === prov && a.enabled !== false) : []
  const personalMember = projectId !== null
    ? personalTeam?.members.find((pm) => memberId(pm) === myId || memberId(pm) === member.agentId)
    : undefined

  const providerOpts: SelectOption<ProviderId | ''>[] = [...(prov ? [] : [{ value: '' as const, label: t('bots.aiUnset') }]), ...PROVIDERS
    .filter((pid) => pid === prov || (providerById.get(pid)?.found && providerById.get(pid)?.enabled !== false))
    .map((pid) => ({ value: pid, label: providerName(pid) }))]

  const accountOpts: SelectOption[] = [
    { value: '', label: t('teamPage.defaultAccount') },
    ...provAccounts.map((a) => ({ value: a.id, label: a.label })),
  ]

  const inheritedModel = ((personalMember?.provider ?? agent.provider) === prov && personalMember?.model) || (agent.provider === prov && agent.model) || null
  const fallbackRawModel = inheritedModel || (prov === 'claude' ? 'sonnet' : '')
  const fallbackModelName = prov ? displayModelName(prov, fallbackRawModel, t('mp.defaultShort'), providerStatus?.models) : t('mp.defaultShort')
  const modelOpts = prov
    ? buildModelOptions(
        prov,
        providerStatus,
        t('sp.team.defaultModel', { model: fallbackModelName }),
        [member.model, inheritedModel],
      )
    : [{ value: '', label: t('sp.team.defaultModel', { model: fallbackModelName }) }]

  const fallbackLevel: Level = personalMember?.level ?? agent.level
  const accessOpts: SelectOption<AccessOpt>[] = [
    { value: '', label: t('sp.team.defaultAccess', { level: t(`hdr.level.${fallbackLevel}`) }) },
    ...LEVELS.map((lv): SelectOption<AccessOpt> => ({ value: lv, label: t(`hdr.level.${lv}`) })),
  ]

  const guestOwner = member.owner && !isLocalOwner(member.owner) ? member.owner : null
  const currentChildren = new Set(childrenOf({ leaderId: null, members: [...allMembers], edges: [...edges] }, myId))
  const others = allMembers.filter((m) => memberId(m) !== myId)

  return (
    <aside className="team-sheet" data-testid="team-sheet" aria-label={t('teamPage.sheet.title')}>
      <header className="team-sheet-head">
        <div className="team-sheet-id">
          {persona ? (
            <BotAvatar shape={persona.avatar.shape} color={persona.avatar.color} size={32} expr={persona.expr} hat={isLeader} />
          ) : (
            <span className="team-av-sm" aria-hidden="true">
              <ProviderMark provider={prov} size={18} />
            </span>
          )}
          <div className="team-sheet-title-wrap">
            <h2 className="team-sheet-name">{member.name ?? agent.name}</h2>
            {isLeader && <span className="team-leader-badge">{t('ch.leader')}</span>}
          </div>
        </div>
        <button type="button" className="icon-btn" data-testid="team-sheet-close" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>
          <XIcon size={15} />
        </button>
      </header>

      <div className="team-sheet-body">
        <label className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.name')}</span>
          <input
            type="text"
            className="team-input"
            data-testid="team-sheet-name"
            maxLength={120}
            value={nameDraft}
            disabled={busy}
            onChange={(e) => setNameDraft(e.target.value)}
            onBlur={commitName}
            onKeyDown={onEnter(commitName)}
          />
        </label>

        <label className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.role')}</span>
          <input
            type="text"
            className="team-input"
            data-testid="team-sheet-role"
            maxLength={120}
            value={roleDraft}
            placeholder={t('teamPage.sheet.rolePh')}
            disabled={busy}
            onChange={(e) => setRoleDraft(e.target.value)}
            onBlur={commitRole}
            onKeyDown={onEnter(commitRole)}
          />
        </label>

        <div className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.provider')}</span>
          <SelectMenu
            value={prov}
            options={providerOpts}
            onChange={(v) => v && onProvider(v)}
            label={t('teamPage.sheet.provider')}
            testid="team-sheet-provider"
            className="team-sheet-select"
            width={240}
            disabled={busy || !!agent.peer}
          />
        </div>

        {provAccounts.length > 0 && (
          <div className="team-field">
            <span className="team-field-label">{t('teamPage.sheet.account')}</span>
            <SelectMenu
              value={member.accountId ?? ''}
              options={accountOpts}
              onChange={onAccount}
              label={t('teamPage.sheet.account')}
              testid="team-sheet-account"
              className="team-sheet-select"
              width={240}
              disabled={busy || !!agent.peer}
            />
          </div>
        )}

        <div className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.model')}</span>
          <SelectMenu
            value={member.model ?? ''}
            options={modelOpts}
            onChange={onModel}
            label={t('teamPage.sheet.model')}
            testid="team-sheet-model"
            className="team-sheet-select"
            width={240}
            disabled={busy}
          />
        </div>

        <div className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.access')}</span>
          <SelectMenu
            value={member.level ?? ''}
            options={accessOpts}
            onChange={onLevel}
            label={t('teamPage.sheet.access')}
            testid="team-sheet-access"
            className="team-sheet-select"
            width={240}
            disabled={busy}
          />
        </div>

        {others.length > 0 && (
          <div className="team-field">
            <span className="team-field-label">{t('teamPage.sheet.delegatesTo')}</span>
            <div className="team-edge-list" data-testid="team-sheet-edges">
              {others.map((other) => {
                const oid = memberId(other)
                const oa = agentById.get(other.agentId)
                const linked = currentChildren.has(oid)
                const wouldCycle = !linked && !addTeamEdge({ leaderId: null, members: [...allMembers], edges: [...edges] }, myId, oid)
                return (
                  <button
                    key={oid}
                    type="button"
                    className="btn team-edge-chip"
                    data-testid={`team-edge-toggle-${oid}`}
                    aria-pressed={linked}
                    disabled={busy || wouldCycle}
                    onClick={() => (linked ? onDisconnect(oid) : onConnect(oid))}
                  >
                    <span>{other.name ?? oa?.name ?? oid}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        <div className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.leader')}</span>
          {isLeader ? (
            <div className="team-sheet-leader-row">
              <div className="team-sheet-note" data-testid="team-sheet-is-leader">{t('teamPage.sheet.isLeader')}</div>
              <button
                type="button"
                className="btn team-sheet-btn"
                data-testid="team-sheet-unset-leader"
                disabled={busy}
                onClick={onUnsetLeader}
              >
                {t('teamPage.unsetLeader')}
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="btn team-sheet-btn"
              data-testid="team-sheet-leader"
              disabled={busy}
              onClick={onMakeLeader}
            >
              {t('teamPage.sheet.makeLeader')}
            </button>
          )}
        </div>

        <div className="team-field">
          <span className="team-field-label">{t('teamPage.sheet.owner')}</span>
          <div className="team-sheet-note" data-testid="team-sheet-owner">
            {guestOwner ?? t('teamPage.sheet.ownerYou')}
          </div>
        </div>
      </div>

      <footer className="team-sheet-foot">
        <button
          type="button"
          className="btn team-sheet-rm"
          data-testid="team-sheet-remove"
          disabled={busy}
          onClick={onRemove}
        >
          <TrashIcon size={14} />
          <span>{t('teamPage.sheet.remove')}</span>
        </button>
      </footer>
    </aside>
  )
}
