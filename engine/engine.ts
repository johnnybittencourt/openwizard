// Wiring: open the db -> take the lease -> recover -> reaper -> worker and tick. HTTP is mounted by main.ts.
// Every rule lives in the modules; this file only connects them and owns the shutdown order.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { BOT_HIDDEN_TOOLS, extraEagerToolNames } from '../shared/agentTools.js'
import { BRAND } from '../shared/brand.js'
import { parseTeam } from '../shared/team.js'
import pkg from '../package.json' with { type: 'json' }
import { clearImportCopy } from './importer.js'
import { repairImported } from './importRepair.js'
import { createActions } from './actions.js'
import { createAutoNotes } from './autoNotes.js'
import { backupAtStart, backupIfDue, freshBackup, isDamaged, replaceDamaged } from './backup.js'
import { createBrowserBridge } from './browserBridge.js'
import { closeMemory, memoryFile, openMemory } from './brain/memory.js'
import { closeVaults } from './brain/vault.js'
import { createCheckpoints } from './checkpoint.js'
import { systemClock } from './clock.js'
import { connectorsForProject, createConnectorCliTokenStore, createConnectorOAuthStore, m365ForProject } from './connectors.js'
import { createM365 } from './m365Auth.js'
import { npxRunner } from './workiq.js'
import { dryRun, onCommit, openDb, trimDeltas, tx } from './db.js'
import { findGlabCli } from './glab.js'
import { createGhLoginManager, findGhCli } from './ghLogin.js'
import { startPrSync } from './pulls.js'
import { wakeByPr } from './prWatch.js'
import { createChecks } from './routineCheck.js'
import { createGit } from './gitexec.js'
import { createOAuthManager } from './mcpOAuth.js'
import { createPeerClient, createPeerHub } from './peer.js'
import { createRelay, relayUrlOf } from './relay.js'
import { ACCOUNT_ENV, type Account, Crash, DEFAULT_SETTINGS, KV, MAX, MS, USAGE_PROBE_PROVIDERS, type Bin, type Effect, type Engine, type EngineOpts, type LimitWindow, type McpServer, type ProviderId, type ProviderModelView,
  type Routine, type Settings, type SignInView, type TurnView, PROMPTS } from './model.js'
import { createRoutineNotifier } from './notify.js'
import { sayIn } from './say.js'
import { cleanEnv, cliAt, cliName, detectProviders, findCli, killTree, killTreeSafely, loginOf, nodeFor, signInsSaved, spawnCli, type Login } from './procs.js'
import { aiServers, stopServers, type CliRoot } from './localtools.js'
import type { ChildProcess } from 'node:child_process'
import { ACTIVE, getAgent, getConv, getPersonalTeam, getProject, getTurn, kvGet, kvSet, many, one } from './rows.js'
import { ADAPTERS } from './providers/index.js'
import { startReaper } from './reaper.js'
import { ownAttachments } from './attachments.js'
import { acquireLease, holdFolder, ownChatFolders, recover } from './recovery.js'
import { createRewinder } from './rewind.js'
import { emit } from './rows.js'
import { forLog, knownSecrets } from './redact.js'
import { readSecretFile, writeSecretFile } from './secretFile.js'
import { createRuntime } from './runtime.js'
import { antigravityCallbackUrl, readSignIn, signInArgs, signOutCli, startAntigravitySignIn } from './signin.js'
import { pump } from './scheduler.js'
import { accountHome, announceProviders, command, defaultAntigravityHome, globalFallback, conversationSnapshot, type Detected, advanceRuns, afterBoot, clockWentBack, dueRoutines, emitRoutineChanged, facts, helperLogin, limitGone, state, stepAtWork, type StoreCtx, taskNotRun, usageReport, worktreesDir } from './store.js'
import { binaryPathOf, pick } from '../shared/settings.js'
import { createTitler } from './titles.js'
import { createWriter, type HelperLogin } from './textgen.js'
import { trustMigration } from './trust.js'
import { startUpkeep } from './upkeep.js'
import { chatFolder } from './worktree.js'
import { createInstaller, createUpdates, npmLatest, officialInstaller, runPlannedUpdate } from './updates.js'
import { createUsageProbe, liveUsage, type UsageAccount, type UsageProbe } from './usageProbe.js'
import { createWorkspaceStore } from './workspace.js'
import { agentToken } from './agentToken.js'
import { createToolHost } from './mcpHttp.js'
import type { ToolSession } from './mcpTools.js'
/** Our tools over stdio (engine/mcp.ts), next to this file in dist. */
const MCP_SCRIPT = fileURLToPath(new URL('./mcp.js', import.meta.url))

/** Plan usage per login, kept across restarts so the footer is not empty until each one's next turn.
 *  Windows that already reset are dropped by the footer itself. */
function savedMap<K extends string, V>(file: string): Map<K, V> {
  let init: [K, V][] = []
  try {
    init = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {}
  const m = new Map(init)
  const save = () => {
    try {
      fs.writeFileSync(file, JSON.stringify([...m]))
    } catch {}
  }
  const set = m.set.bind(m), del = m.delete.bind(m)
  m.set = (k, v) => (set(k, v), save(), m)
  m.delete = (k) => del(k) && (save(), true)
  return m
}

/** Only this user opens it (not on Windows, where the profile folder already is). A drive without permissions, or a folder of another user, stays as it is. */
function ownerOnly(dir: string): void {
  if (process.platform !== 'win32') try { fs.chmodSync(dir, 0o700) } catch { /* see above */ }
}

export async function openEngine(o: EngineOpts): Promise<Engine> {
  fs.mkdirSync(o.dataDir, { recursive: true, mode: 0o700 }) // conversations are private to this user
  // First of all: what comes before the database opens (a restore, a repair) moves files another engine would be using.
  const letGo = holdFolder(o.dataDir, o.clock ?? systemClock)
  try {
    return await open(o, letGo)
  } catch (e) {
    letGo()
    throw e
  }
}

async function open(o: EngineOpts, letGo: () => void): Promise<Engine> {
  const clock = o.clock ?? systemClock
  ownerOnly(o.dataDir)
  const env = o.env ?? process.env
  // Folders of chats without a project: in the home, except under <BRAND>_HOME (tests, portable runs), which keeps everything inside.
  const chatsDir = o.chatsDir ?? (env[`${BRAND.envPrefix}_HOME`] ? path.join(o.dataDir, 'chats') : path.join(os.homedir(), BRAND.dataDir, 'chats'))
  if (!o.chatsDir && process.platform !== 'win32') { // chats, notes and copies live under it: private too, also where it already exists
    fs.mkdirSync(path.dirname(chatsDir), { recursive: true, mode: 0o700 })
    ownerOnly(path.dirname(chatsDir))
  }
  const backupSrc = { data: o.dataDir, brain: path.join(path.dirname(chatsDir), 'brain') }
  // A staged restore, or the copy after an app update, happens before the database opens.
  let slow = false
  const onSlow = () => { // desktop/engine.cjs waits as long as it takes from this line on
    if (!slow) console.log('copying data')
    slow = true
  }
  const atStart = await backupAtStart({ src: backupSrc, dataDir: o.dataDir, appVersion: pkg.version, now: new Date(clock.now()), onCopy: onSlow })
  if (atStart.error) console.error('[backup]', forLog(atStart.error))
  let db!: ReturnType<typeof openDb>
  let lease!: ReturnType<typeof acquireLease>
  const adapters = { ...ADAPTERS, ...o.adapters }
  const settings = (): Settings => {
    const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(KV.settings) as { value: string } | undefined
    return { ...DEFAULT_SETTINGS, ...(row ? JSON.parse(row.value) : {}), ...o.settings }
  }
  sayIn(() => settings().lang)
  const start = () => {
    db = openDb(path.join(o.dataDir, 'engine.db'), onSlow)
    let held: typeof lease | undefined
    try {
      held = lease = acquireLease(db, clock) // a second engine on this data dir is refused (LeaseHeld)
      trustMigration(db)
      ownAttachments(db) // before recover: it deletes the files of uploads never sent
      recover(db, { clock, settings: settings(), caps: (p) => adapters[p]?.caps, prevClean: lease.prevClean,
        after: (cut, rewinds) => afterBoot({ db, clock, env, chatsDir, dataDir: o.dataDir, settings, caps: (p) => adapters[p]?.caps, bin: () => undefined, closing: () => false }, cut, rewinds) })
      ownChatFolders(db, chatsDir, !!atStart.restored)
    } catch (e) {
      held?.release(false)
      db.close()
      throw e
    }
  }
  let replaced: { from: number | null } | null = null
  try {
    start()
  } catch (e) {
    if (!isDamaged(e)) throw e
    onSlow()
    try {
      replaced = { from: replaceDamaged({ src: backupSrc, dataDir: o.dataDir, now: new Date(clock.now()) }) }
    } catch (why) {
      console.error('[backup]', forLog(why))
      throw e
    }
    start()
  }
  const found = new Map<ProviderId, { custom: string; bin: Bin | undefined }>()
  // Every spawn (turns, sign-in, usage probe, status) goes through here, so a custom binary (Settings) is used everywhere.
  const bin = (p: ProviderId): Bin | undefined => {
    if (o.bins) return o.bins[p]
    if (p === 'openai') return undefined // HTTP-only, no CLI
    const custom = binaryPathOf(settings().prefs, p)
    if (found.get(p)?.custom !== custom) {
      const at = custom ? cliAt(custom, { env }) : null
      found.set(p, { custom, bin: at ? ('error' in at ? undefined : at) : findCli(cliName(p), { dataDir: o.dataDir, env }) ?? undefined })
    }
    return found.get(p)!.bin
  }
  let detected: Partial<Record<ProviderId, Detected>> = {}
  let checking = !o.bins
  let self: { url: string; token: string } | null = null // set by connect() once the HTTP API listens
  const scoped = (conversationId: string, agent: string | null): string => {
    if (!self || !agent) return self?.token ?? ''
    const t = agentToken(self.token, conversationId, agent)
    knownSecrets.add(t)
    return t
  }
  const drafts = new Map<string, ToolSession>() // of chats not sent yet whose AI is already open: the database does not know them
  /** What our own tools offer an agent in a chat (null until the HTTP API is up). */
  const toolSession = (conversationId: string, agentId?: string): ToolSession | null => {
    if (!self) return null
    const conv = getConv(db, conversationId)
    const draft = !conv && drafts.get(`${conversationId}\n${agentId}`)
    if (draft) return draft
    // The agent running the turn: a bot called into someone else's chat gets its own tool set, not the owner's.
    const agent = agentId ?? conv?.agent_id ?? null
    const persona = agent ? getAgent(db, agent)?.persona ?? null : null
    let personaTools: unknown
    try { personaTools = persona ? (JSON.parse(persona) as { tools?: unknown }).tools : undefined } catch { /* stored by personaOf: valid */ }
    return { url: self.url, token: scoped(conversationId, agent), conversation: conversationId, ...(agent && { agent }),
      bot: persona !== null && !(Array.isArray(personaTools) && personaTools.includes('browser')),
      hide: persona !== null && conv && agent !== conv.agent_id ? BOT_HIDDEN_TOOLS : [],
      // Microsoft 365's base tier: our server lists its tools for the capabilities this chat's connector has.
      m365: (m365.baseAvailable() ? m365ForProject(o.dataDir, conv?.project_id ?? null, agent) : null)?.caps ?? [],
      eager: conv && agent ? extraEagerToolNames({
        agentId: agent,
        projectId: conv.project_id,
        channel: conv.channel,
        projectTeam: parseTeam(conv.project_id ? getProject(db, conv.project_id)?.team : undefined),
        personalTeam: getPersonalTeam(db),
        bot: persona !== null,
        guest: agent !== conv.agent_id,
      }) : [] }
  }
  /** Our tools as a CLI gets them: this engine's own address, and the stdio script for an agent that cannot reach a URL. */
  const toolServer = (s: ToolSession): McpServer => {
    const bin = nodeFor(MCP_SCRIPT, env)
    const p = BRAND.envPrefix
    return { name: BRAND.id, command: bin.command, args: bin.args, env: { ...bin.env, [`${p}_URL`]: s.url, [`${p}_TOKEN`]: s.token,
      [`${p}_CONVERSATION`]: s.conversation, ...(s.agent && { [`${p}_AGENT`]: s.agent }), ...(s.bot && { [`${p}_BOT`]: '1' }),
      ...(s.hide?.length && { [`${p}_HIDE`]: s.hide.join(',') }), ...(s.m365?.length && { [`${p}_M365`]: s.m365.join(',') }),
      ...(s.eager?.length && { [`${p}_EAGER_TOOLS`]: s.eager.join(',') }) },
      waitMs: MS.toolWait, ...(s.eager?.includes('delegate_task') && { team: true as const }), ...(s.agent && { url: `${s.url}/api/mcp`, headers: { Authorization: `Bearer ${s.token}` } }) }
  }
  const logins = new Map<string, { login: 'ok' | 'no' | 'unknown'; plan: string | null; email: string | null }>()
  const signIns = new Map<string, { url: string | null; userCode?: string; p: ChildProcess }>()
  const accountLimits = savedMap<string, LimitWindow[]>(path.join(o.dataDir, 'account-limits.json'))
  const limitsProbed = new Set<ProviderId>()
  const limitsAt = savedMap<string, number>(path.join(o.dataDir, 'limits-at.json')) // by provider, or account id
  const providerModels = new Map<ProviderId, ProviderModelView[]>() // each CLI's own list, refreshed by the probe; memory only
  let closing = false
  const keysFile = path.join(o.dataDir, 'keys.json')
  let keys: Record<string, string> = {}
  const removed = new Set(kvGet<string[]>(db, KV.keysRemoved)) // taken out here, still in the file because the disk refused the save
  const loadKeys = () => {
    const parsed: unknown = JSON.parse(readSecretFile(keysFile) ?? 'null') // nothing to read: what is in memory stays
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    keys = Object.fromEntries(Object.entries(parsed as Record<string, string>).filter(([id]) => !removed.has(id)))
    for (const k of Object.values(keys)) if (typeof k === 'string' && k.length >= 6) knownSecrets.add(k) // never echoed back
  }
  const saveKeys = (next: Record<string, string>) => {
    writeSecretFile(keysFile, JSON.stringify(next))
    if (kvGet(db, KV.keysRemoved)) kvSet(db, KV.keysRemoved, null)
    keys = next
    removed.clear()
  }
  loadKeys()
  if (removed.size && readSecretFile(keysFile) !== undefined) try { saveKeys(keys) } catch (e) { console.error('[keys]', forLog(e)) } // still refused: they stay out all the same
  const setKey = (agentId: string, key: string | null) => {
    loadKeys() // a start that could not read the file saw no keys: they must not be written away
    const { [agentId]: _old, ...rest } = keys
    const next = key ? { ...rest, [agentId]: key } : rest
    if (key && key.length >= 6) knownSecrets.add(key)
    if (!key) (removed.add(agentId), (keys = next)) // not used from now on: it may belong to the site the connection just left
    try {
      saveKeys(next)
    } catch (e) {
      if (removed.size) kvSet(db, KV.keysRemoved, [...removed]) // nor after a restart
      throw e
    }
  }
  const siteOf = (url: string | null | undefined): string => (url && URL.canParse(url) ? new URL(url).origin : '')
  const notifier = createRoutineNotifier({
    now: () => clock.now(),
    onChanged: (routineId) => {
      try {
        emitRoutineChanged(ctx, routineId)
      } catch (e) {
        if (!(e instanceof Crash)) console.error('[notify]', forLog(e))
      }
    },
  })
  const ctx: StoreCtx = { db, clock, env, chatsDir, dataDir: o.dataDir, replaced, key: (id) => keys[id],
    settings, caps: (p) => adapters[p]?.caps, bin, closing: () => closing, detected: () => detected, limits: savedMap(path.join(o.dataDir, 'limits.json')),
    accountLimits: () => accountLimits, limitsProbed: () => limitsProbed, limitsAt, models: (p) => providerModels.get(p), latest: (p) => updates.latest(p), updateState: (p) => updates.stateOf(p), setupState: (p) => installer.stateOf(p), checking: () => checking,
    logins: () => logins,
    signIns: () => new Map<string, SignInView>([...signIns].map(([k, v]) => [k, { url: v.url, ...(v.userCode && { userCode: v.userCode }) }])),
    notifyLast: (id) => notifier.lastOf(id),
    onRoutineNotify: (ev) => notifier.onRunState(ev),
    onRoutineNotifyClear: (id) => notifier.clear(id),
    mcp: (conversationId, agentId) => {
      const conv = getConv(db, conversationId)
      const own = toolSession(conversationId, agentId)
      return [...(own ? [toolServer(own)] : []), ...connectorsForProject(o.dataDir, conv?.project_id ?? null, agentId ?? conv?.agent_id ?? null)]
    } }

  fs.rmSync(path.join(o.dataDir, PROMPTS), { recursive: true, force: true }) // left by an engine that died
  const reaper = startReaper()
  const pumpNow = () => {
    const s = settings()
    pump(db, clock, { closing, fallback: globalFallback(s), autoFallback: Boolean(s.prefs?.autoFallback), failed: (d) => taskNotRun(ctx, d) })
  }
  const settle = () => {
    try {
      pumpNow()
    } catch (e) {
      if (!(e instanceof Crash)) console.error('[pump]', forLog(e))
    }
  }
  const f = facts(ctx)
  // Git: the one tests inject, else the system's. gh: with injected bins (tests) only an injected one, never the real CLI.
  const dirs = { data: o.dataDir, chats: chatsDir, worktrees: worktreesDir(ctx) }
  clearImportCopy(dirs.data)
  const git = createGit({ bin: o.bins?.git ?? findCli('git'), findGit: () => findCli('git'), dataDir: dirs.data, chatsDir: dirs.chats, worktreesDir: dirs.worktrees,
    home: os.homedir() })
  const oauth = createOAuthManager({
    dataDir: dirs.data,
    store: createConnectorOAuthStore(dirs.data),
    now: () => clock.now(),
    getBaseUrl: () => self?.url ?? null,
    security: o.oauthSecurity,
  })
  let windowVisible = true
  const visibleListeners = new Set<() => void>()
  const isVisible = (): boolean => windowVisible
  const setVisible = (v: boolean): void => {
    if (v === windowVisible) return
    windowVisible = v
    if (v && !closing) for (const fn of visibleListeners) fn()
  }
  const bins = { gh: o.bins ? (o.bins.gh ?? null) : findGhCli(env), glab: o.bins ? (o.bins.glab ?? null) : findGlabCli(env) }
  const ghLogin = createGhLoginManager({
    store: createConnectorCliTokenStore(dirs.data),
    getGhBin: () => (o.bins ? bins.gh : (bins.gh ?? (bins.gh = findGhCli(env)))),
    env,
    isVisible,
  })
  // Microsoft 365: Graph through our public app (its id: OPENWIZARD_M365_CLIENT_ID, else the setting), Work IQ on top.
  const m365 = createM365({ dataDir: dirs.data, run: npxRunner(env), now: () => clock.now(),
    clientId: () => (env[`${BRAND.envPrefix}_M365_CLIENT_ID`] ?? String(pick(settings().prefs, 'm365ClientId'))).trim() })
  /** Wakes the sharing UIs (peer links and the relay change outside any command). */
  const shareChanged = () => {
    if (closing) return
    try {
      tx(db, () => emit({ db, clock, now: clock.now() }, 'engine', 'share.changed', { shareId: '' }))
    } catch { /* a closing or crashed engine writes nothing */ }
  }
  // Sharing: this host on a relay (one's own on the internet, or this computer's on its network) while it has live shares (once the API listens), tunnels to hosts joined.
  const relay = createRelay({ db, clock, url: () => relayUrlOf(env, settings().prefs), lan: () => pick(settings().prefs, 'shareLan') === true,
    target: () => self?.url ?? null, onChange: shareChanged })
  // Sharing: guests' AIs run on their machines through the hub; this machine's AIs answer other people's shares through the client.
  const peers = {
    hub: createPeerHub({ db, clock, caps: (p) => adapters[p]?.caps }),
    client: createPeerClient({ db, clock, dataDir: o.dataDir, adapters, bin, env, key: (id) => keys[id], fetch: relay.client.fetch,
      onChange: shareChanged }),
  }
  const claudeLogin: HelperLogin = (x) => {
    const l = helperLogin(db, x)
    return l && (accountEnv('claude', l.accountId) as Record<string, string>)
  }
  const kit = { git, cp: createCheckpoints({ db, facts: f, clock, git, env }), rewinder: createRewinder({ db, facts: f, git }),
    actions: createActions({ db, facts: f, reaper }), bins, dirs, write: createWriter({ bin, settings, cwd: o.dataDir, db, clock, login: claudeLogin }), helperLogin: claudeLogin,
    oauth, ghLogin, m365, baseUrl: () => self?.url ?? null, workspace: createWorkspaceStore(), browser: createBrowserBridge(), tools: createToolHost(toolSession), get updates() { return updates },
    peers, relay }
  const updateProviderModels = (provider: ProviderId, models: ProviderModelView[]) => {
    if (closing || JSON.stringify(providerModels.get(provider)) === JSON.stringify(models)) return
    providerModels.set(provider, models)
    try {
      announceProviders(ctx, provider)
    } catch (e) {
      if (!(e instanceof Crash)) console.error('[models]', forLog(e))
    }
  }
  const unasked = new Set<string>() // extra accounts whose sign-in check waits for their turn to end (heldLogin)
  let worked: UsageProbe['turn'] | undefined // set once the usage probe exists
  // ponytail: built apart so `cp` passes before the runtime's deps type names it (no excess-property check on a variable).
  const deps = { db, clock, facts: f, servers: { of: (root: CliRoot) => aiServers([root]), stop: stopServers }, adapters, settings, bins: o.bins, env: o.env, sleepGapMs: o.sleepGapMs ?? 30_000, pump: settle,
    lease, cp: kit.cp, adapterFor: (agentId: string) => peers.hub.adapterFor(agentId), onModels: updateProviderModels,
    onWork: (provider: ProviderId, accountId: string | null, working: boolean, answered?: boolean) => {
      worked?.(provider, accountId, working, answered)
      if (!working && !closing && accountId && unasked.delete(accountId)) void refreshAccounts(accountId)
    },
    folder: (conversationId: string) => chatFolder({ db, clock, git, dirs }, conversationId),
    delegates: (turnId: string) => { // planning is not the time to start others: that one still asks
      const t = one<{ conversation_id: string; agent_id: string }>(db, 'SELECT conversation_id, agent_id FROM turns WHERE id = ? AND plan = 0', turnId)
      return Boolean(t && toolSession(t.conversation_id, t.agent_id)?.eager?.includes('delegate_task'))
    } }
  const runtime = createRuntime(deps)
  const withQuiet = (x: TurnView): TurnView => { // memory only (the watchdog clock), never a column
    const quietSince = runtime.quiet(x.id)
    return quietSince === undefined ? x : { ...x, quietSince }
  }
  const isBusy = (): boolean =>
    Boolean(one(db, `SELECT 1 FROM turns WHERE state IN ${ACTIVE} LIMIT 1`) || stepAtWork(db))
  let busy = false
  const syncBusy = (forceOff = false) => {
    let on = false
    if (!forceOff && !closing) {
      try {
        on = isBusy()
      } catch {
        return
      }
    }
    if (on === busy) return
    busy = on
    try {
      process.send?.({ type: 'busy', on })
    } catch {}
  }
  const unsub = onCommit(db, settle) // pump commits only on change, so this never loops
  const unsubBusy = onCommit(db, () => syncBusy())
  settle()
  syncBusy()
  runtime.wake()
  kit.rewinder.kick() // a rewind cut by the last exit (restoring/undoing) resumes
  oauth.start()
  ghLogin.start()
  if (!o.bins && !o.clock) m365.startDaily() // never in tests: it would run Work IQ
  visibleListeners.add(() => ghLogin.onVisible())
  const needsFastTick = (): boolean => {
    if ([...runtime.live.values()].some((l) => !l.kept)) return true // one kept for a server waits for the slow tick
    try {
      const soon = clock.now() + MS.leaseBeat
      return Boolean(
        one(db, `SELECT 1 FROM turns WHERE state IN ${ACTIVE} LIMIT 1`)
        || one(db, `SELECT 1 FROM attention WHERE state = 'pending' LIMIT 1`)
        || stepAtWork(db)
        || one(db, `SELECT 1 FROM routines WHERE enabled = 1 AND next_at IS NOT NULL AND next_at <= ? LIMIT 1`, soon),
      )
    } catch {
      return false
    }
  }
  // Idle: 2 min without a command or a running turn and the daily backup runs if due (many people close the app after using it);
  // 30 min, and every 30 min from then on, and exact memory duplicates are merged and old text chunks leave the events. Background commits (provider checks, plan usage) are not activity.
  const IDLE_COPY_MS = 2 * 60 * 1000
  const IDLE_TIDY_MS = 30 * 60 * 1000
  let copyDue = true // once per quiet period
  let copying = false
  let copyAfter = 0
  let lastActive = clock.now()
  let lastTick = lastActive
  let tidying: Promise<unknown> = Promise.resolve()
  const idleTidy = () => {
    const now = clock.now()
    // Back from sleep: the person is probably here.
    if (busy || now - lastTick > (o.sleepGapMs ?? 30_000)) lastActive = now
    lastTick = now
    if (now - lastActive < IDLE_COPY_MS) copyDue = true
    else if (copyDue && !copying && now >= copyAfter) {
      copyDue = false
      copying = true
      tidying = backupIfDue({ src: backupSrc, dataDir: o.dataDir, appVersion: pkg.version, now: new Date(now) }).catch((err) => {
        copyAfter = clock.now() + IDLE_TIDY_MS
        console.error('[backup]', forLog(err))
      }).finally(() => { copying = false })
    }
    if (now - lastActive < IDLE_TIDY_MS) return
    lastActive = now
    try {
      if (fs.existsSync(memoryFile(o.dataDir))) openMemory(o.dataDir).consolidate(false)
    } catch (err) {
      console.error('[memory]', forLog(err))
    }
    copyDue = true
    // Not during a copy: it holds a snapshot, and the write-ahead file would grow by all that is deleted.
    if (!copying) tidying = trimDeltas(db, MAX.sseBacklog, () => !closing && !busy && !copying && lastActive === now)
      .catch((err) => console.error('[events]', forLog(err)))
  }
  /** A write that fails (a full disk) must not end the engine: the next tick tries again. */
  const attempt = (fn: () => unknown) => {
    try {
      fn()
    } catch (e) {
      if (e instanceof Crash) throw e
      console.error('[routine]', forLog(e))
    }
  }
  const checks = createChecks({ ctx, actions: kit.actions, folder: deps.folder, attempt })
  // Due routines become commands like any other: one transaction each, idempotent by id (see dueRoutines).
  let seen = 0 // 0: the clock may have changed while the app was closed
  const tick = () => {
    runtime.tick()
    if (closing) return
    idleTidy()
    const now = clock.now()
    if (now < seen || !seen) attempt(() => clockWentBack(ctx))
    seen = now
    attempt(() => { for (const c of dueRoutines(ctx)) attempt(() => checks.due(c) || command(ctx, c)) })
    attempt(() => advanceRuns(ctx))
  }
  let tickTimer: NodeJS.Timeout | undefined
  let tickSlow = false
  const scheduleTick = () => {
    if (o.clock || closing) return
    clearTimeout(tickTimer)
    const fast = needsFastTick()
    tickSlow = !fast
    tickTimer = setTimeout(() => {
      tickTimer = undefined
      if (closing) return
      tick()
      scheduleTick()
    }, fast ? MS.tick : MS.leaseBeat)
    tickTimer.unref()
  }
  const unsubTick = o.clock ? () => {} : onCommit(db, () => {
    if (tickSlow) scheduleTick()
  })
  scheduleTick()
  const titler = createTitler({ db, clock, settings, bin, cwd: o.dataDir, closing: () => closing, login: claudeLogin })
  const unsubTitles = onCommit(db, titler.check)
  const autoNotes = createAutoNotes(ctx)
  const unsubNotes = onCommit(db, autoNotes.check)
  autoNotes.check() // what the last exit left

  // Accounts: each one's login through its CLI's status command, with its folder in the env (memory only, like detection).
  const accountEnv = (provider: ProviderId, accountId: string | null): NodeJS.ProcessEnv => {
    const out: NodeJS.ProcessEnv = accountId && ACCOUNT_ENV[provider]
      ? { [ACCOUNT_ENV[provider]!]: accountHome(ctx, accountId) }
      : {}
    if (provider === 'antigravity') {
      const loginKey = accountId ?? 'default:antigravity'
      if (!accountId && fs.existsSync(defaultAntigravityHome(ctx))) {
        out.GEMINI_HOME = defaultAntigravityHome(ctx)
      }
      const providerKey = keys[`provider:${loginKey}`]
      if (providerKey) {
        const authMethod = kvGet<string>(db, `import:antigravity_auth:${loginKey}`)
        out[authMethod === 'agent-platform' ? 'GOOGLE_API_KEY' : 'GEMINI_API_KEY'] = providerKey
      }
    }
    return out
  }

  const isLoginEnabled = (loginKey: string): boolean => {
    const row = one<{ enabled: number }>(db, 'SELECT enabled FROM login_prefs WHERE login = ?', loginKey)
    return row ? row.enabled !== 0 : true
  }

  // Which CLIs exist is slow to learn (spawns --version), so it never blocks the boot. Tests pass bins and skip it.
  // signed: a sign-in or sign-out of that AI just ended, so it is asked even beside a turn (which still runs on the login of before).
  const redetect = (fresh = false, timed = false, signed?: ProviderId) => {
    if (fresh) found.clear()
    return detectProviders(fresh, {
      dataDir: o.dataDir,
      env,
      envFor: (id) => accountEnv(id, null),
      timed,
      held: (id) => (id === signed ? undefined : heldLogin(id, null)),
      isEnabled: (id) => isLoginEnabled(`default:${id}`),
      binaryPath: (id) => binaryPathOf(settings().prefs, id),
    }).then((rows) => {
      if (closing) return
      detected = Object.fromEntries(rows.map((r) => [r.id, r]))
      checking = false
      announceProviders(ctx)
    }).catch((e) => console.error('[detect]', forLog(e)))
  }
  const detectedOnce = o.bins ? Promise.resolve() : redetect()
  void detectedOnce.then(() => (o.bins ? undefined : refreshAccounts()))
  // Newer provider CLI versions (setting "Verificar atualizações"): asked of the registry now and then, never in tests.
  const updates = createUpdates({ enabled: () => pick(settings().prefs, 'enableProviderUpdateChecks') === true, installed: () => Object.fromEntries(Object.entries(detected).map(([k, v]) => [k, v?.version ?? null])),
    installOf: (p) => detected[p]?.install ?? 'unknown', isVisible,
    fetchLatest: (pkg) => npmLatest(pkg), run: (p, plan) => runPlannedUpdate(p, plan, o.dataDir), redetect: () => redetect(true), now: () => clock.now(), onChange: () => announceProviders(ctx) })
  const installer = createInstaller({ bin: (p) => (o.bins ? null : officialInstaller(p, env)), redetect: () => redetect(true), found: (p) => detected[p]?.found === true,
    installed: (p) => void (detected[p]?.login !== 'ok' && signIn(p, null)), onChange: () => void (closing || announceProviders(ctx)) })
  const stopUpdates = !o.bins && !o.clock ? updates.start() : () => {}
  // "Intervalo de verificação dos provedores": each CLI is looked at again now and then while a window is visible.
  let healthTimer: NodeJS.Timeout | undefined
  let healthMissed = false
  const healthLoop = () => {
    const waitMs = Math.max(30, Number(pick(settings().prefs, 'providerHealthRefreshInterval'))) * 1000
    healthTimer = setTimeout(() => {
      if (closing) return
      if (!isVisible()) {
        healthMissed = true
        return
      }
      healthMissed = false
      void redetect(true, true).finally(() => closing || healthLoop())
    }, waitMs)
    healthTimer.unref()
  }
  if (!o.bins && !o.clock) {
    healthLoop()
    visibleListeners.add(() => {
      if (!healthMissed || closing) return
      healthMissed = false
      void redetect(true, true).finally(() => closing || healthLoop())
    })
  }

  const changed = (provider: ProviderId, accountId: string | null) =>
    tx(db, () => emit({ db, clock, now: clock.now() }, 'engine', 'account.changed', { accountId, provider }))
  /** What is known of a login while a turn uses it; one not known to be fine is "not checked", never "signed out". */
  const heldLogin = (p: ProviderId, accountId: string | null): Login | undefined => {
    if (!isProviderBusy(p, accountId)) return undefined
    const d = detected[p], l = accountId ? logins.get(accountId) : d && { login: d.login, plan: d.account, email: d.email }
    if (l?.login === 'ok') return { login: 'ok', account: l.plan ?? null, email: l.email ?? null }
    if (accountId) unasked.add(accountId)
    return { login: 'unknown', account: null }
  }
  async function refreshAccounts(only?: string, signed = false): Promise<void> {
    for (const a of many<Account>(db, 'SELECT * FROM accounts')) {
      if (closing || (only && a.id !== only) || !isLoginEnabled(a.id)) continue
      const b = bin(a.provider)
      if (!b) continue
      const l = await loginOf(a.provider, b, accountEnv(a.provider, a.id), () => (signed ? undefined : heldLogin(a.provider, a.id)))
      if (closing) return
      logins.set(a.id, { login: l.login, plan: l.account, email: l.email ?? null })
      changed(a.provider, a.id)
    }
  }
  /** The CLI's own sign-in, hidden: it opens the browser and prints a fallback URL (caught for the UI); a code the person
   *  pastes goes to its stdin. On a server (headless) the link-and-code login runs and its one-time code is caught too.
   *  On exit the login is checked again. One per account (key: id or 'default:<provider>'). */
  function signIn(provider: ProviderId, accountId: string | null) {
    const args = signInArgs(provider, o.headless === true)
    const b = bin(provider)
    if ((!args && provider !== 'antigravity') || !b) return { ok: false, code: 'sign_in_unsupported' }
    if (accountId && !one(db, 'SELECT 1 FROM accounts WHERE id = ? AND provider = ?', accountId, provider)) return { ok: false, code: 'account_not_found' }
    const key = accountId ?? `default:${provider}`
    if (signIns.has(key)) return { ok: true }
    const after = (ok: boolean) => {
      signIns.delete(key)
      if (closing) return
      runtime.relogin(provider, accountId)
      if (ok) dropLimits(provider, accountId) // maybe another account: its windows never mix with the last one's
      changed(provider, accountId)
      void (accountId ? refreshAccounts(accountId, ok) : redetect(true, false, ok ? provider : undefined)).then(() => {
        const login = accountId ? logins.get(accountId)?.login : detected[provider]?.login
        if (ok && login === 'ok' && !closing) limitGone(ctx, provider, accountId, true) // another account, or a new plan: tried again once
        if (!closing && !o.bins) void usageProbe.probeAccount({ provider, accountId, env: accountEnv(provider, accountId) })
      })
    }
    if (provider === 'antigravity') {
      // Production's flow: agy acp on this login's profile, file storage, the Google link caught and shown (UI opens it).
      const home = accountId ? accountHome(ctx, accountId) : defaultAntigravityHome(ctx)
      const entry: { url: string | null; p: ChildProcess } = { url: null, p: undefined as unknown as ChildProcess }
      signIns.set(key, entry)
      entry.p = startAntigravitySignIn(b, home, { ...cleanEnv(env), ...accountEnv(provider, accountId) }, {
        url: (url) => {
          entry.url = url
          changed(provider, accountId)
        },
        done: (ok) => signIns.get(key) === entry && after(ok),
      })
      setTimeout(() => signIns.get(key) === entry && killTree(entry.p), 5 * 60_000).unref() // production's AUTH_TIMEOUT_MS
      changed(provider, accountId)
      return { ok: true }
    }
    const p = spawnCli(b, args!, { cwd: os.tmpdir(), env: { ...cleanEnv(env), ...accountEnv(provider, accountId), OW_ALLOW_BROWSER: '1' } })
    const entry: { url: string | null; userCode?: string; p: ChildProcess } = { url: null, p }
    signIns.set(key, entry)
    let out = '' // chunks can split a link or a code: read what came so far (capped)
    const read = (c: Buffer) => {
      if (out.length > 16_384) return
      out += String(c)
      const seen = readSignIn(out)
      if ((seen.url && !entry.url) || (seen.userCode && !entry.userCode)) {
        entry.url ??= seen.url ?? null
        if (seen.userCode) entry.userCode ??= seen.userCode
        changed(provider, accountId)
      }
    }
    p.stdout?.on('data', read)
    p.stderr?.on('data', read)
    p.on('error', () => {})
    p.on('close', (code) => after(code === 0))
    setTimeout(() => signIns.get(key) === entry && killTree(p), 10 * 60_000).unref() // an abandoned sign-in never lingers
    changed(provider, accountId)
    return { ok: true }
  }
  const dropLimits = (provider: ProviderId, accountId: string | null): void => {
    limitsAt.delete(accountId ?? provider)
    if (accountId) accountLimits.delete(accountId)
    else ctx.limits?.delete(provider)
  }
  const signInKey = (provider: ProviderId, accountId: string | null) => accountId ?? `default:${provider}`
  async function signOut(provider: ProviderId, accountId: string | null): Promise<{ ok: boolean; code?: string }> {
    if (accountId && !one(db, 'SELECT 1 FROM accounts WHERE id = ? AND provider = ?', accountId, provider)) return { ok: false, code: 'account_not_found' }
    const key = signInKey(provider, accountId)
    const active = signIns.get(key)
    if (active) {
      killTree(active.p)
      signIns.delete(key)
    }
    const res = await signOutCli(provider, bin(provider), { ...cleanEnv(env), ...accountEnv(provider, accountId) })
    if (!res.ok || closing) return res
    runtime.relogin(provider, accountId)
    const keyName = `provider:${key}`
    if (keys[keyName]) setKey(keyName, null)
    dropLimits(provider, accountId)
    if (accountId) {
      logins.set(accountId, { login: 'no', plan: null, email: null })
      changed(provider, accountId)
      await refreshAccounts(accountId, true)
    } else {
      if (detected[provider]) detected[provider] = { ...detected[provider]!, login: 'no', account: null, email: null }
      if (!o.bins) await redetect(true, false, provider)
      else announceProviders(ctx, provider)
    }
    return { ok: true }
  }

  // Background plan-usage probe: asks the CLIs soon after boot, every 5 min, during long turns and soon after each one, without spending tokens.
  const isProviderBusy = (p: ProviderId, accountId?: string | null): boolean => // every running turn has its live session
    [...runtime.live.values()].some((l) => l.provider === p && (accountId === undefined || (l.account ?? null) === accountId) && (l.state === 'busy' || l.state === 'opening'))
  const probeAccounts = (): UsageAccount[] => {
    const out: UsageAccount[] = []
    const extras = many<Account>(db, 'SELECT * FROM accounts ORDER BY created_at, id')
    for (const p of USAGE_PROBE_PROVIDERS) {
      if (isLoginEnabled(`default:${p}`) && detected[p]?.login !== 'no') {
        out.push({ provider: p, accountId: null, env: accountEnv(p, null) })
      }
      for (const a of extras) {
        if (a.provider !== p || !isLoginEnabled(a.id) || logins.get(a.id)?.login === 'no') continue
        out.push({ provider: p, accountId: a.id, env: accountEnv(p, a.id) })
      }
    }
    return out
  }
  const usageProbe = createUsageProbe({
    env,
    bin,
    accounts: probeAccounts,
    isProviderBusy,
    live: (p, accountId) => liveUsage(runtime.live.values(), p, accountId),
    readAt: (p, accountId) => limitsAt.get(accountId ?? p) ?? 0,
    onLoginGone: (p, accountId) => void limitsAt.delete(accountId ?? p),
    isAccountEnabled: (p, accountId) => isLoginEnabled(accountId ?? `default:${p}`),
    hasModels: (p) => (providerModels.get(p)?.length ?? 0) > 0,
    closing: () => closing,
    isVisible,
    onLimits(provider, windows, accountId) {
      if (closing) return
      try {
        f.limits(provider, windows, accountId)
      } catch (e) {
        if (!(e instanceof Crash)) console.error('[usageProbe]', forLog(e))
      }
    },
    onModels(provider, models) {
      if (closing || JSON.stringify(providerModels.get(provider)) === JSON.stringify(models)) return
      providerModels.set(provider, models)
      try {
        announceProviders(ctx, provider)
      } catch (e) {
        if (!(e instanceof Crash)) console.error('[usageProbe]', forLog(e))
      }
    },
    async onAccount(provider, accountId, l) {
      if (!accountId && !detected[provider]) await detectedOnce // the first read may come before the CLIs are known
      if (closing) return
      try {
        if (accountId === null) {
          const cur = detected[provider]
          if (!cur) return
          const nextEmail = l.login === 'ok' ? (l.email ?? cur.email ?? null) : null
          if (cur.login === l.login && cur.account === l.account && (cur.email ?? null) === nextEmail) return
          detected[provider] = { ...cur, login: l.login, account: l.account, email: nextEmail }
          announceProviders(ctx, provider)
        } else {
          const cur = logins.get(accountId)
          const nextEmail = l.login === 'ok' ? (l.email ?? cur?.email ?? null) : null
          if (cur && cur.login === l.login && cur.plan === l.account && cur.email === nextEmail) return
          logins.set(accountId, { login: l.login, plan: l.account, email: nextEmail })
          changed(provider, accountId)
        }
      } catch (e) {
        if (!(e instanceof Crash)) console.error('[usageProbe]', forLog(e))
      }
    },
    onProbed(provider, accountId) {
      if (closing || accountId !== null || limitsProbed.has(provider)) return
      limitsProbed.add(provider)
      try {
        announceProviders(ctx, provider)
      } catch (e) {
        if (!(e instanceof Crash)) console.error('[usageProbe]', forLog(e))
      }
    },
  })
  if (!o.bins && !o.clock) {
    usageProbe.start()
    worked = usageProbe.turn
    visibleListeners.add(() => usageProbe.onVisible())
  }
  // Linked pull requests that are still open are re-read now and then while visible (rule: shared/pulls.ts syncDue). Never in tests.
  const stopPrSync = !o.bins && !o.clock ? startPrSync({ db, gh: () => bins.gh, glab: () => bins.glab, dataDir: dirs.data, now: () => clock.now(), isVisible, news: () => { if (!closing) attempt(() => wakeByPr(ctx)) } }) : () => {}
  // Repositories fetched and worktrees cleaned by the Settings' rules, pausing/backing off when hidden. Never in tests.
  // Chats an older importer brought incomplete are completed once, well after the start. Never in tests.
  const repairTimer = o.bins || o.clock ? undefined : setTimeout(() => {
    void repairImported({ db, clock, dataDir: dirs.data, chatsDir: dirs.chats, git, closing: () => closing,
      backup: async (had) => (await freshBackup({ src: backupSrc, dataDir: o.dataDir, appVersion: pkg.version, now: new Date(clock.now()), had })).name })
      .then((r) => { if (r) console.log('[import] completed what an older version left out:', JSON.stringify(r)) }, (e) => console.error('[import]', forLog(e)))
  }, 90_000).unref()
  const stopUpkeep = !o.bins && !o.clock ? startUpkeep({ db, git, clock, settings, dirs, closing: () => closing, isVisible }) : () => {}

  let done = false
  const stop = () => {
    done = true
    closing = true
    clearTimeout(repairTimer)
    const probes = usageProbe.stop()
    stopPrSync()
    stopUpkeep()
    stopUpdates()
    clearTimeout(healthTimer)
    notifier.close()
    oauth.close()
    ghLogin.close()
    m365.close()
    kit.browser.close()
    peers.client.close()
    peers.hub.close()
    relay.close()
    clearTimeout(tickTimer)
    unsub()
    unsubBusy()
    unsubTick()
    unsubTitles()
    unsubNotes()
    autoNotes.stop()
    visibleListeners.clear()
    syncBusy(true)
    return probes
  }
  return {
    db,
    clock,
    live: runtime.live,
    kit,
    command(raw, auth) {
      lastActive = clock.now()
      const upd = (raw as { type?: unknown; payload?: { agentId?: unknown; endpoint?: unknown } } | null)
      const movedId = upd?.type === 'agent.update' && upd.payload?.endpoint !== undefined ? String(upd.payload.agentId) : ''
      const oldSite = movedId && siteOf(getAgent(db, movedId)?.endpoint)
      const r = command(ctx, raw, auth)
      if (!('error' in r) && r.receipt.type === 'settings.update') relay.host.sync() // people let in, or shut out, right away
      // An API connection pointed at another site: the key saved for the old one is not sent there.
      if (movedId && keys[movedId] && siteOf(getAgent(db, movedId)?.endpoint) !== oldSite) setKey(movedId, null)
      if ('receipt' in r && !r.replayed && r.receipt.status === 'accepted' && r.receipt.type === 'login.update') {
        const pay = (raw as { payload?: { login?: string; enabled?: boolean } })?.payload
        if (pay?.enabled === true && pay.login && !o.bins) {
          if (pay.login.startsWith('default:')) {
            const pid = pay.login.slice(8) as ProviderId
            void redetect(true).then(() => {
              if (!closing) void usageProbe.probeAccount({ provider: pid, accountId: null, env: accountEnv(pid, null) })
            })
          } else {
            const acc = one<Account>(db, 'SELECT * FROM accounts WHERE id = ?', pay.login)
            if (acc) {
              void refreshAccounts(acc.id).then(() => {
                if (!closing) void usageProbe.probeAccount({ provider: acc.provider, accountId: acc.id, env: accountEnv(acc.provider, acc.id) })
              })
            }
          }
        }
      }
      if ('receipt' in r && !r.replayed && r.receipt.status === 'accepted' && r.receipt.type === 'account.create')
        void refreshAccounts(String(r.receipt.result?.accountId)) // a new folder: 'needs login' right away
      if ('receipt' in r && !r.replayed && r.receipt.status === 'accepted' && r.receipt.type === 'account.delete') {
        const deletedId = String(r.receipt.result?.accountId ?? '')
        if (deletedId) {
          const active = signIns.get(deletedId)
          if (active) {
            killTree(active.p)
            signIns.delete(deletedId)
          }
          logins.delete(deletedId)
          accountLimits.delete(deletedId)
          limitsAt.delete(deletedId)
          const keyName = `provider:${deletedId}`
          if (keys[keyName]) setKey(keyName, null)
        }
      }
      // A rewind with files (or its undo) runs outside the command: the rewinder picks it up after the commit.
      if ('receipt' in r && !r.replayed && r.receipt.status === 'accepted'
        && (r.receipt.type === 'conversation.rewind' || r.receipt.type === 'rewind.undo')) kit.rewinder.kick()
      if ('receipt' in r && !r.replayed && r.receipt.status === 'accepted'
        && r.receipt.type === 'conversation.delete' && r.receipt.result?.deleted === true) {
        const deletedConv = String(r.receipt.result.conversationId ?? '')
        if (deletedConv) kit.actions.stopFor(deletedConv)
      }
      return r
    },
    state: () => {
      const s = state(ctx)
      return { ...s, conversations: s.conversations.map((c) => (c.activeTurn ? { ...c, activeTurn: withQuiet(c.activeTurn) } : c)) }
    },
    snapshot(id, before) {
      const snap = conversationSnapshot(ctx, id, before)
      if (!snap?.turn) return snap
      return { ...snap, turn: withQuiet(snap.turn), active: snap.active?.map(withQuiet) }
    },
    usage: (q) => usageReport(ctx, q),
    warm(commands, auth) {
      const id = (commands.at(-1) as { payload?: { conversationId?: unknown } } | undefined)?.payload?.conversationId
      if (closing || typeof id !== 'string') return
      const isNew = !getConv(db, id)
      const opens = dryRun(db, () => {
        for (const c of commands) {
          const r = command(ctx, c, auth)
          if (!('receipt' in r) || r.receipt.status !== 'accepted') return []
        }
        pumpNow()
        const effects = db.prepare(`SELECT * FROM effects e WHERE kind = 'startTurn' AND state = 'pending'
          AND EXISTS (SELECT 1 FROM deliveries d WHERE d.lane = e.lane AND d.conversation_id = ?)`).all(id) as Effect[]
        return effects.flatMap((e) => {
          const c = f.claimStart(e.id)
          if (!c) return []
          const t = getTurn(db, c.turnId)!
          const key = `${id}\n${t.agent_id}`
          const tools = isNew && toolSession(id, t.agent_id)
          if (tools) drafts.set(key, tools)
          return [{ lane: e.lane, agentId: t.agent_id, provider: t.provider, open: c.open, unused: () => {
            drafts.delete(key)
            if (isNew && !closing && !getConv(db, id)) fs.rmdir(path.join(chatsDir, id), () => {}) // its folder, when still empty
          } }]
        })
      })
      for (const o of opens) runtime.warm(o)
    },
    tick,
    setVisible,
    connect: (url, token) => {
      self = { url, token }
      knownSecrets.add(token) // agents get it for our MCP server: never shown back in a chat or a log
      relay.host.sync() // live shares from before: back on the relay
    },
    signIn,
    signOut,
    signInCode(provider, accountId, code) {
      const e = signIns.get(signInKey(provider, accountId))
      if (!e) return false
      if (provider === 'antigravity') {
        // A redirect pasted from another machine goes to agy's own loopback listener, as production forwards it.
        const cb = e.url ? antigravityCallbackUrl(e.url, code) : undefined
        if (!cb) return false
        void fetch(cb, { redirect: 'manual' }).catch(() => {})
        return true
      }
      e.p.stdin?.write(`${code.trim()}\n`)
      return true
    },
    setKey,
    async refreshProviders() {
      loadKeys()
      if (o.bins) {
        await refreshAccounts()
        return
      }
      // The logins known now are read right away; the check of each CLI takes some seconds more, and may find another one signed in.
      const key = (a: UsageAccount) => a.accountId ?? a.provider
      const known = new Set(probeAccounts().map(key))
      await Promise.all([usageProbe.probeAll().catch(() => {}), redetect(true).then(() => refreshAccounts())])
      if (!closing) await Promise.all(probeAccounts().filter((a) => !known.has(key(a))).map((a) => usageProbe.probeAccount(a)))
    },
    refreshUsage: () => usageProbe.refresh(),
    async notifyTest(routineId) {
      const r = one<Routine>(db, 'SELECT * FROM routines WHERE id = ?', routineId)
      if (!r) return null
      return notifier.sendTest(r)
    },
    checkTest: (routineId) => checks.test(routineId),
    install: (provider) => installer.start(provider),
    installCancel: (provider) => installer.cancel(provider),
    signInCancel(provider, accountId) {
      const e = signIns.get(signInKey(provider, accountId))
      if (e) killTree(e.p)
    },
    async idle() {
      await runtime.idle()
      await git.drain()
      await notifier.drain()
      await checks.drain()
      await tidying
    },
    // Clean shutdown writes no facts: turns still running stay active and the next boot recovers them.
    async close() {
      if (done) return
      const probes = stop()
      try {
        tx(db, () => emit({ db, clock, now: clock.now() }, 'engine', 'engine.closing', {}))
      } catch { /* a crashed engine writes nothing */ }
      // A process mid-turn may have children of its own (a tool's shell); on Windows a polite exit orphans them,
      // so its whole tree goes now, while the parent still links it. Idle processes get the polite close.
      runtime.detach()
      const roots = [...runtime.live].flatMap(([id, l]) => (l.session?.pid && l.toolAt ? [{ id, pid: l.session.pid, since: l.toolAt }] : []))
      if (roots.length) stopServers(await Promise.race([aiServers(roots).catch(() => []), new Promise<[]>((ok) => setTimeout(ok, MS.closeGrace, []).unref())])) // looked up while their parent still links them
      const cut = [...runtime.live.values()].flatMap((l) => ((l.turnId || l.kept) && l.session?.pid ? [killTreeSafely(l.session.pid)] : []))
      git.killAll()
      kit.actions.stopAll()
      kit.browser.close()
      await Promise.all([probes, ...cut, signInsSaved()])
      await runtime.close()
      await git.drain() // captures cut by killAll end quietly, before the DB they read closes
      try {
        lease.release(true)
      } catch { /* idem */ }
      reaper.disconnect()
      closeMemory(o.dataDir)
      closeVaults(o.dataDir)
      db.close()
      letGo()
    },
    abandon() {
      if (done) return
      void stop()
      runtime.abandon()
      git.killAll()
      kit.actions.stopAll()
      kit.browser.close()
      lease.release(false)
      reaper.disconnect() // as after a real crash: the reaper kills what is left
      closeMemory(o.dataDir)
      closeVaults(o.dataDir)
      db.close()
      letGo()
    },
  }
}
