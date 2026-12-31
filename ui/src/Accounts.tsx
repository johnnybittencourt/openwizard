// Settings → Provedores, laid out as production does it: one card, the logins on the left (each CLI's default login, its
// extra accounts, the API connections, then the CLIs not installed), the selected one on the right: status, name and colour,
// the sign-in (the CLI's own login run hidden: browser, copied link, a pasted code when it asks), where it runs and its
// models. "Adicionar provedor" opens the add panel in the right column: another account for a CLI, or an API connection.
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { ACCOUNT_ENV, type AgentView, type LimitWindow, type ProviderId, type ProviderStatus, type SignInView } from '../../shared/views.js'
import { Pop } from './App.js'
import { once } from '../../shared/once.js'
import { api, command, make, postJson } from './engine.js'
import { useT } from './i18n.js'
import { AlertIcon, ArrowUpIcon, CopyIcon, DownloadIcon, PlusIcon, ProviderMark, RefreshIcon, TrashIcon } from './icons.js'
import { ProviderModels } from './ProviderModels.js'
import { providerUpdateAll } from './UpdateEverythingDialog.js'
import { SelectMenu } from './SelectMenu.js'
import { Switch } from './Settings.js'
import { setSetting, useSetting } from './settingsStore.js'
import { binaryPathOf, withBinaryPath } from '../../shared/settings.js'
import { LOAD_WEIGHTS } from '../../shared/loadBalance.js'
import { providerSummary, type ProviderSummary } from '../../shared/providerStatus.js'
import { errorKey, LOGIN_CMD, name, windowLabel } from './status.js'
import { toast, useEngineState } from './store.js'
import { ACCENTS } from './themes.js'
import './accounts.css'

const SIGN_IN: ProviderId[] = ['claude', 'codex', 'antigravity']
const SIGN_OUT: ProviderId[] = ['claude', 'codex', 'antigravity', 'opencode', 'gemini']
const INSTALL_CMD: Partial<Record<ProviderId, string>> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  gemini: 'npm install -g @google/gemini-cli',
  opencode: 'npm install -g opencode-ai',
}
const INSTALL_DOCS: Partial<Record<ProviderId, string>> = {
  claude: 'https://docs.anthropic.com/en/docs/claude-code/overview',
  codex: 'https://github.com/openai/codex',
  gemini: 'https://github.com/google-gemini/gemini-cli',
  opencode: 'https://opencode.ai/docs',
  antigravity: 'https://antigravity.google/docs',
}
export const signIn = (provider: ProviderId, accountId: string | null, extra: Record<string, unknown> = {}) =>
  api('/api/signin', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider, accountId, ...extra }) })
const signOut = (provider: ProviderId, accountId: string | null) =>
  api('/api/signout', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider, accountId }) })
const copy = (text: string) => navigator.clipboard.writeText(text).then(() => true, () => false)

const left = (ms: number): string => {
  const m = Math.max(0, Math.ceil(ms / 60_000))
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), r = m % 60
  return d ? `${d}d ${h}h` : h ? `${h}h ${r}m` : `${r}m`
}
/** "v1.2.3" for a version that starts with a digit, as production prints it. */
const vLabel = (version: string | null | undefined): string => (version ? (/^\d/.test(version) ? `v${version}` : version) : '')

/** Header actions: update every CLI with a safe command, and refresh provider detection, plans, usage and updates now. */
function ProviderCheckButton() {
  const t = useT()
  const providers = useEngineState()?.providers ?? []
  const [checking, setChecking] = useState(false)
  // ponytail: "checked" = when this window last got a providers push; an engine checkedAt per provider if it ever drifts.
  const checkedAt = useRef(Date.now())
  useMemo(() => { checkedAt.current = Date.now() }, [providers])
  const [, tick] = useState(0)
  // Relabels "checked Xm ago" once a minute.
  useEffect(() => { const i = setInterval(() => tick((n) => n + 1), 60_000); return () => clearInterval(i) }, [])
  const ago = Math.floor((Date.now() - checkedAt.current) / 60_000)
  const updatable = providers.filter((p) => p.latest && p.updateCommand && p.update?.status !== 'running').map((p) => p.id)
  const check = async () => {
    setChecking(true)
    const r = await postJson('/api/providers/refresh')
    setChecking(false)
    toast({ text: t(r.status === 200 ? 'upd.prov.checked' : 'upd.checkFailed') })
  }
  return (
    <>
      {updatable.length > 0 && (
        <button type="button" className="btn ghost prov-head-btn" data-testid="provider-update-all"
          onClick={() => void providerUpdateAll(updatable).then((ok) => ok || toast({ text: t('upd.prov.notStarted') }))}>
          {t('providers.updateAll')}
        </button>
      )}
      <button type="button" className="btn ghost prov-head-btn" data-testid="provider-check-updates" disabled={checking} aria-busy={checking} onClick={() => void check()}>
        <RefreshIcon size={14} />
        {checking ? t('providers.checking') : ago < 1 ? t('providers.checkedNow') : t('providers.checkedAgo', { n: ago })}
      </button>
    </>
  )
}

/** One entry of the list: a CLI login (the default one or an extra account) or an API connection. */
type Login = { kind: 'login'; key: string; p: ProviderStatus; accountId: string | null; label: string | null /* null: the default login */
  login: 'ok' | 'no' | 'unknown'; plan: string | null; email: string | null; enabled: boolean; color: string | null; weight: number; signingIn?: SignInView
  folder?: string; limits: LimitWindow[]; many: boolean }
type Entry = Login | { kind: 'api'; key: string; agent: AgentView }

const entryName = (e: Entry): string => (e.kind === 'api' ? e.agent.name : e.label ?? e.p.label ?? name(e.p.id))

function useEntries(): Entry[] {
  const s = useEngineState()
  return useMemo(() => {
    const now = Date.now()
    const all = s?.providers ?? []
    const accounts = s?.accounts ?? []
    const out: Entry[] = []
    const logins = (p: ProviderStatus) => {
      const mine = accounts.filter((a) => a.provider === p.id)
      out.push({ kind: 'login', key: `default:${p.id}`, p, accountId: null, label: null, login: p.login ?? 'unknown', plan: p.account ?? null,
        email: p.email ?? null, enabled: p.enabled !== false, color: p.color ?? null, weight: p.weight ?? 50, signingIn: s?.defaultSignIn?.[p.id],
        limits: (p.limits ?? []).filter((w) => w.resetsAt === null || w.resetsAt > now), many: mine.length > 0 })
      for (const a of mine) out.push({ kind: 'login', key: a.id, p, accountId: a.id, label: a.label, login: a.login, plan: a.plan,
        email: a.email ?? null, enabled: a.enabled !== false, color: a.color ?? null, weight: a.weight ?? 50, signingIn: a.signingIn, folder: a.folder,
        limits: (a.limits ?? []).filter((w) => w.resetsAt === null || w.resetsAt > now), many: true })
    }
    for (const p of all) if (p.found && p.id !== 'openai') logins(p)
    for (const a of s?.agents ?? []) if (a.provider === 'openai' && !a.archived && a.endpoint) out.push({ kind: 'api', key: `api:${a.id}`, agent: a })
    for (const p of all) if (!p.found && p.id !== 'openai') logins(p)
    return out
  }, [s])
}

type Status = { tone: ProviderSummary['tone']; headline: string; detail: string | null }
/** production's getProviderSummary, on our login states (rules in shared/providerStatus.ts). */
function useStatus() {
  const t = useT()
  return (e: Login): Status => {
    if (e.p.pathError) return { tone: 'warning', headline: t(`providers.pathErr.${e.p.pathError}`, { path: e.p.path ?? '' }), detail: null }
    const sum = providerSummary({ enabled: e.enabled, found: e.p.found, status: e.p.status, login: e.login, isDefault: e.accountId === null, email: e.email, plan: e.plan })
    return { tone: sum.tone, headline: t(`providers.st.${sum.key}`, { email: e.email ?? '', label: e.plan ?? '' }), detail: sum.key === 'notFound' ? t('providers.st.notFoundDetail') : null }
  }
}
const untested = (p: ProviderStatus) => Boolean(p.version && p.testedVersion && p.version !== p.testedVersion)
const hasAdvisory = (p: ProviderStatus) => Boolean(p.latest || p.update?.status === 'running' || p.update?.status === 'failed')

export function ProviderCards() {
  const t = useT()
  const entries = useEntries()
  const [picked, setPicked] = useState<string | null>(null)
  const [adding, setAdding] = useState<{ provider: ProviderId | 'api' | null } | null>(null)
  const selected = entries.find((e) => e.key === picked) ?? entries[0] ?? null
  const add = (provider: ProviderId | 'api' | null = null) => setAdding({ provider })
  return (
    <>
    <div className="page-head prov-head">
      <h2 className="page-title">
        {t('providers.title')}
        <button type="button" className="icon-btn prov-title-add" data-testid="providers-add-icon" aria-label={t('providers.add')} title={t('providers.add')}
          onClick={() => add()}>
          <PlusIcon size={14} />
        </button>
      </h2>
      <div className="page-head-actions"><ProviderCheckButton /></div>
    </div>
    <div className="prov" data-testid="providers">
      <div className="prov-list">
        {entries.map((e) => (
          <ListRow key={e.key} e={e} selected={!adding && selected?.key === e.key} onSelect={() => (setAdding(null), setPicked(e.key))} />
        ))}
        <button type="button" className="prov-add-row" data-testid="providers-add" onClick={() => add()}>
          <PlusIcon size={16} />
          {t('providers.add')}
        </button>
      </div>
      <div className="prov-detail" data-testid="provider-detail">
        {adding ? (
          <AddProvider key={adding.provider ?? ''} initial={adding.provider} done={(key) => (setAdding(null), key && setPicked(key))} />
        ) : selected ? (
          <>
            {selected.kind === 'api' ? <ApiEditor e={selected} onRemoved={() => setPicked(null)} /> : <LoginEditor key={selected.key} e={selected} onRemoved={() => setPicked(`default:${selected.p.id}`)} />}
            {selected.kind === 'login' && selected.p.found && ACCOUNT_ENV[selected.p.id] && (
              <div className="prov-foot">
                <button type="button" className="btn" data-testid={`acc-add-${selected.p.id}`} onClick={() => add(selected.p.id)}>
                  <PlusIcon size={14} />
                  {t('providers.addAnother')}
                </button>
              </div>
            )}
          </>
        ) : (
          <p className="muted prov-none">{t('providers.none')}</p>
        )}
      </div>
    </div>
    </>
  )
}

function Dot({ tone }: { tone: Status['tone'] }) {
  return tone === 'warning' ? <span className="prov-dot" data-tone={tone} aria-hidden="true" /> : null
}

function Mark({ provider, color }: { provider: ProviderId; color: string | null }) {
  return (
    <span className="prov-mark">
      <ProviderMark provider={provider} size={18} />
      {color && <span className="prov-mark-badge" style={{ background: color }} aria-hidden="true" />}
    </span>
  )
}

function ListRow({ e, selected, onSelect }: { e: Entry; selected: boolean; onSelect(): void }) {
  const t = useT()
  const status = useStatus()
  const label = entryName(e)
  const testid = e.kind === 'api' ? 'api-row' : e.accountId ? `account-${e.accountId}` : `provider-${e.p.id}`
  if (e.kind === 'api') {
    return (
      <div className="prov-row" aria-current={selected || undefined} data-testid={testid}>
        <button type="button" className="prov-row-select" aria-label={t('providers.select', { name: label })} aria-pressed={selected} onClick={onSelect} />
        <Mark provider="openai" color={null} />
        <span className="prov-row-text">
          <span className="prov-row-name"><span className="prov-name">{label}</span></span>
          <span className="prov-row-status">{e.agent.model} · {hostOf(e.agent.endpoint)}</span>
        </span>
      </div>
    )
  }
  const st = status(e)
  const version = vLabel(e.p.version)
  return (
    <div className="prov-row" aria-current={selected || undefined} data-off={!e.enabled || undefined} data-testid={testid}>
      <button type="button" className="prov-row-select" aria-label={t('providers.select', { name: label })} aria-pressed={selected} onClick={onSelect} />
      <Mark provider={e.p.id} color={e.color} />
      <span className="prov-row-text">
        <span className="prov-row-name">
          <span className="prov-name">{label}</span>
          {version && <code className="prov-version">{version}</code>}
          {e.enabled && e.accountId === null && untested(e.p) && <Untested p={e.p} />}
          {e.enabled && e.accountId === null && hasAdvisory(e.p) && <Advisory p={e.p} small />}
        </span>
        <span className="prov-row-status">
          <Dot tone={st.tone} />
          <span>{e.signingIn ? t('providers.acct.starting') : st.headline}{st.tone !== 'ok' && st.tone !== 'off' && st.detail ? ` · ${st.detail}` : ''}</span>
        </span>
      </span>
      <span className="prov-switch">
        <Switch testid={e.accountId === null ? `provider-enabled-${e.p.id}` : 'acc-enabled'} label={t('providers.enable', { name: label })} on={e.enabled}
          onChange={(enabled) => void command('login.update', { login: e.key, enabled })} />
      </span>
    </div>
  )
}

const hostOf = (url: string | null): string => {
  try {
    return url ? new URL(url).host : ''
  } catch {
    return url ?? ''
  }
}

function Untested({ p }: { p: ProviderStatus }) {
  const t = useT()
  const tip = t('providers.untestedTip', { version: vLabel(p.testedVersion) })
  return (
    <span className="prov-icon prov-warn" role="img" data-testid={`provider-untested-${p.id}`} aria-label={tip} title={tip}>
      <AlertIcon size={14} />
    </span>
  )
}

/** The version popover beside a CLI's version: a newer release, with Atualizar agora and the command to run by hand. */
function Advisory({ p, small }: { p: ProviderStatus; small?: boolean }) {
  const t = useT()
  const st = p.update?.status
  const running = st === 'running'
  const problem = (st === 'failed' || st === 'unchanged') && p.update?.message ? p.update.message : null
  const title = running ? t('providers.updating') : st === 'failed' ? t('upd.prov.failed', { name: name(p.id) })
    : st === 'succeeded' ? t('upd.prov.done', { name: name(p.id), version: vLabel(p.version) }) : t('providers.updateAvailable')
  const canRun = Boolean(p.latest && p.updateCommand && st !== 'succeeded')
  const run = () => void providerUpdateAll([p.id]).then((ok) => ok || toast({ text: t('upd.prov.notStarted') }))
  const cmd = p.updateCommand
  return (
    <Pop className={small ? 'icon-btn prov-icon prov-adv' : 'icon-btn prov-adv'} testid={small ? `provider-update-${p.id}` : undefined} width={300}
      label={title} title={title} button={<ArrowUpIcon size={small ? 13 : 14} />}>
      {() => (
        <div className="prov-adv-pop" aria-label={title}>
          <div>
            <p className="prov-adv-title">{title}</p>
            <p className="prov-adv-detail">{p.latest ? t('providers.updateDetail', { version: vLabel(p.latest) }) : p.update?.message ?? ''}</p>
          </div>
          {canRun && (
            <button type="button" className="btn prov-adv-run" data-testid={`provider-update-run-${p.id}`} disabled={running} onClick={run}>
              <DownloadIcon size={14} />
              {t(running ? 'providers.updating' : 'providers.updateNow')}
            </button>
          )}
          {problem && <p className="prov-adv-problem" aria-live="polite">{problem}</p>}
          {canRun && cmd && <p className="prov-adv-or"><span>{t('providers.updateManual')}</span></p>}
          {cmd && (
            <div className="prov-adv-cmd">
              <code>{cmd}</code>
              <button type="button" className="icon-btn" aria-label={t('providers.copyCommand')} title={t('providers.copyCommand')}
                onClick={() => void copy(cmd).then((ok) => ok && toast({ text: t('providers.commandCopied', { name: name(p.id) }) }))}>
                <CopyIcon size={13} />
              </button>
            </div>
          )}
          {!cmd && p.updateUrl && (
            <a className="link-btn" href={p.updateUrl} target="_blank" rel="noreferrer noopener">{t('upd.prov.howTo')}</a>
          )}
        </div>
      )}
    </Pop>
  )
}

/** A detail section: production's SettingsSection (title with icon and actions, then its rows). */
function Section({ title, icon, actions, children }: { title: string; icon?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="prov-sec">
      <header className="prov-sec-head">
        {icon}
        <h3 className="prov-sec-title">{title}</h3>
        {actions && <span className="prov-sec-actions">{actions}</span>}
      </header>
      {children}
    </section>
  )
}

function Field({ title, desc, children, sub }: { title: string; desc?: ReactNode; children?: ReactNode; sub?: ReactNode }) {
  return (
    <div className="prov-field">
      <div className="prov-field-main">
        <div className="row-text">
          <div className="row-title">{title}</div>
          {desc && <div className="row-desc">{desc}</div>}
        </div>
        {children && <div className="prov-field-ctl">{children}</div>}
      </div>
      {sub}
    </div>
  )
}

function LoginEditor({ e, onRemoved }: { e: Login; onRemoved(): void }) {
  const t = useT()
  const status = useStatus()
  const balancing = useSetting('loadBalancingEnabled') === true
  const [err, setErr] = useState<string | null>(null)
  const [label, setLabel] = useState(e.label ?? '')
  useEffect(() => {
    setLabel(e.label ?? '')
  }, [e.label])
  const st = status(e)
  const display = entryName(e)
  const version = vLabel(e.p.version)
  const env = ACCOUNT_ENV[e.p.id]
  const setTune = (patch: { enabled?: boolean; color?: string; weight?: number }) => void command('login.update', { login: e.key, ...patch })
  const weightOptions = useMemo(() => LOAD_WEIGHTS.map((w) => ({ value: String(w), label: t(('acc.load.' + w) as Key) })), [t])
  const rename = async () => {
    if (!e.accountId || !label.trim() || label.trim() === e.label) return setLabel(e.label ?? '')
    const r = await command('account.rename', { accountId: e.accountId, label })
    setErr(r?.ok ? null : r?.code ?? 'offline')
  }
  const remove = async () => {
    if (!e.accountId || !confirm(t('providers.deleteConfirm', { name: display }))) return
    const r = await command('account.delete', { accountId: e.accountId })
    if (r?.ok) {
      setErr(null)
      onRemoved()
    } else {
      setErr(r?.code ?? 'offline')
    }
  }
  const now = Date.now()
  return (
    <>
      <Section title={display} icon={<Mark provider={e.p.id} color={e.color} />} actions={
        <>
          {version && <code className="prov-version">{version}</code>}
          {e.accountId === null && hasAdvisory(e.p) && <Advisory p={e.p} />}
          {e.accountId && (
            <button type="button" className="icon-btn prov-danger" data-testid="acc-delete" aria-label={t('providers.delete', { name: display })}
              title={t('providers.delete', { name: display })} onClick={() => void remove()}>
              <TrashIcon size={14} />
            </button>
          )}
        </>
      }>
        <Field title={t('providers.status')} desc={
          <span className="prov-status" data-testid="provider-status">
            <Dot tone={st.tone} />
            <span>{st.headline}</span>
            {st.tone !== 'ok' && st.detail && <span>· {st.detail}</span>}
            {e.enabled && e.p.found && untested(e.p) && <span title={t('acc.testedWith', { version: vLabel(e.p.testedVersion) })}>· {t('providers.st.limited')}</span>}
          </span>
        } />
        <Field title={t('providers.displayName')}>
          {e.p.found && env && <AccentPicker color={e.color} name={display} onPick={(color) => setTune({ color })} />}
          <input className="set-text prov-name-input" value={e.accountId ? label : ''} placeholder={e.p.label ?? name(e.p.id)} maxLength={60} spellCheck={false}
            disabled={!e.accountId} aria-label={t('providers.displayName')} data-testid={e.accountId ? 'acc-rename' : undefined}
            onChange={(ev) => setLabel(ev.target.value)} onBlur={() => void rename()}
            onKeyDown={(ev) => (ev.key === 'Enter' ? ev.currentTarget.blur() : ev.key === 'Escape' && setLabel(e.label ?? ''))} />
        </Field>
        {e.limits.length > 0 && (
          <Field title={t('providers.usage')} sub={<PlanUsage limits={e.limits} now={now} />} />
        )}
        {e.many && balancing && env && (
          <Field title={t('acc.load')}>
            <SelectMenu value={String(e.weight)} options={weightOptions} onChange={(v) => setTune({ weight: Number(v) })} label={t('acc.load')}
              title={t('acc.load')} testid="acc-weight" disabled={!e.enabled} width={160} align="right" />
          </Field>
        )}
        {err && <p className="pop-error prov-err" role="alert">{t(errorKey(err))}</p>}
      </Section>
      {e.p.found ? (
        <Section title={t('providers.setup')}>
          <AccountRow e={e} />
        </Section>
      ) : (
        <Section title={t('providers.setup')}>
          <InstallHint provider={e.p.id} />
        </Section>
      )}
      {(e.accountId === null || e.folder) && (
        <Section title={t('providers.runtime')}>
          {e.accountId === null ? <BinaryPathField p={e.p} /> : e.p.path && (
            <Field title={t('providers.binary')} desc={t('providers.binaryDesc', { name: name(e.p.id) })}
              sub={<code className="prov-path" data-testid="provider-binary-path">{e.p.path}</code>} />
          )}
          {e.folder && env && (
            <Field title={t('providers.folder', { env })} desc={t('providers.folderDesc', { name: name(e.p.id) })}
              sub={<code className="prov-path">{e.folder}</code>} />
          )}
        </Section>
      )}
      {e.p.found && (
        <Section title={t('mdl.title')}>
          <div className="prov-models" data-testid={`acc-models-${e.p.id}`}>
            <ProviderModels p={e.p} />
          </div>
        </Section>
      )}
    </>
  )
}

/** Production's binary path: a custom executable for this provider (path or command name; empty = found on PATH). Shows the
 *  full path that actually runs, or the error when the custom one is invalid (the engine never falls back silently). */
function BinaryPathField({ p }: { p: ProviderStatus }) {
  const t = useT()
  const all = useSetting('providerBinaryPaths')
  const saved = binaryPathOf({ providerBinaryPaths: all }, p.id)
  const [value, setValue] = useState(saved)
  useEffect(() => setValue(saved), [saved])
  const save = async () => {
    if (value.trim() === saved) return setValue(saved)
    if (await setSetting('providerBinaryPaths', withBinaryPath({ providerBinaryPaths: all }, p.id, value))) await postJson('/api/providers/refresh')
  }
  return (
    <Field title={t('providers.binary')} desc={t('providers.binaryHelp')} sub={
      <>
        <input className="set-text prov-path-input" value={value} placeholder={t('providers.binaryPh', { name: name(p.id) })} spellCheck={false}
          aria-label={t('providers.binary')} data-testid="provider-binary-input" onChange={(ev) => setValue(ev.target.value)} onBlur={() => void save()}
          onKeyDown={(ev) => (ev.key === 'Enter' ? ev.currentTarget.blur() : ev.key === 'Escape' && setValue(saved))} />
        {p.pathError
          ? <p className="pop-error prov-err" role="alert" data-testid="provider-binary-error">{t(`providers.pathErr.${p.pathError}`, { path: p.path ?? '' })}</p>
          : p.path && <code className="prov-path" data-testid="provider-binary-path">{p.path}</code>}
      </>
    } />
  )
}

function AccentPicker({ color, name: who, onPick }: { color: string | null; name: string; onPick(color: string): void }) {
  const t = useT()
  return (
    <Pop className="icon-btn prov-accent" testid="acc-color" width={200} label={t('providers.accent')} title={t('providers.accent')}
      button={color ? <span className="acc-swatch" style={{ background: color }} aria-hidden="true" /> : <PlusIcon size={14} />}>
      {(close) => (
        <div className="acc-menu-color" aria-label={`${t('providers.accent')} · ${who}`}>
          <div className="acc-menu-color-head">
            <span>{t('providers.accent')}</span>
            {color && <button type="button" className="link-btn" onClick={() => (onPick(''), close())}>{t('acc.colorClear')}</button>}
          </div>
          <div className="acc-swatches" role="group" aria-label={t('providers.accent')}>
            {ACCENTS.map((c) => (
              <button key={c} type="button" className="acc-swatch-btn" aria-pressed={color === c} aria-label={c} style={{ background: c }}
                onClick={() => (onPick(c), close())} />
            ))}
          </div>
        </div>
      )}
    </Pop>
  )
}

function PlanUsage({ limits, now }: { limits: LimitWindow[]; now: number }) {
  const t = useT()
  return (
    <div className="acc-usage">
      {limits.map((w, i) => {
        const label = windowLabel(t, w)
        return (
          <div key={`${w.mins}-${i}`} className="acc-meter" data-warn={w.usedPercent >= 80 || undefined}>
            <span className="acc-meter-label">{label}</span>
            <span className="acc-meter-track" role="meter" aria-valuenow={w.usedPercent} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
              <span className="acc-meter-fill" style={{ width: `${Math.min(100, Math.max(0, w.usedPercent))}%` }} />
            </span>
            <span className="acc-meter-pct">{w.usedPercent}%</span>
            <span className="acc-meter-reset">{w.resetsAt !== null ? t('usage.resets', { left: left(w.resetsAt - now) }) : ''}</span>
          </div>
        )
      })}
    </div>
  )
}

export function InstallCommand({ provider }: { provider: ProviderId }) {
  const t = useT()
  const cmd = INSTALL_CMD[provider]
  return cmd ? (
    <div className="prov-adv-cmd prov-term" data-testid={`provider-install-${provider}`}>
      <code>{cmd}</code>
      <button type="button" className="icon-btn" aria-label={t('providers.copyCommand')} title={t('providers.copyCommand')}
        onClick={() => void copy(cmd).then((ok) => ok && toast({ text: t('providers.installCopied', { name: name(provider) }) }))}>
        <CopyIcon size={13} />
      </button>
    </div>
  ) : null
}
export function InstallDocs({ provider }: { provider: ProviderId }) {
  const t = useT()
  const docs = INSTALL_DOCS[provider]
  return docs ? (
    <a className="btn" href={docs} target="_blank" rel="noreferrer noopener" data-testid={`provider-docs-${provider}`}>
      {t('providers.installDocs')}
    </a>
  ) : null
}

/** Error state when a CLI is not detected: shows production's install hint, copyable install command, and docs link. */
function InstallHint({ provider }: { provider: ProviderId }) {
  const t = useT()
  return (
    <Field title={t('providers.st.notFound')} desc={t('providers.installHint')} sub={<InstallCommand provider={provider} />}>
      <InstallDocs provider={provider} />
    </Field>
  )
}

/** production's ProviderAuthenticationSection ("Conta"): what the sign-in is doing, sign-in / change / sign-out controls. */
function AccountRow({ e }: { e: Login }) {
  const t = useT()
  const [err, setErr] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [code, setCode] = useState('')
  const provider = e.p.id
  const display = entryName(e)
  const active = Boolean(e.signingIn)
  const signedIn = e.login === 'ok'
  const url = e.signingIn?.url ?? null
  const userCode = e.signingIn?.userCode
  // Antigravity's sign-in never opens a browser itself (production's flow): open its Google link once it shows up.
  useEffect(() => {
    if (provider === 'antigravity' && url) window.open(url, '_blank', 'noopener,noreferrer')
  }, [provider, url])
  const run = async (extra: Record<string, unknown> = {}) => {
    setPending(true)
    const r = await signIn(provider, e.accountId, extra).catch(() => null)
    const b = (await r?.json().catch(() => null)) as { ok?: boolean; code?: string } | null
    setPending(false)
    setErr(b?.ok ? null : b?.code ?? 'offline')
    return Boolean(b?.ok)
  }
  const doSignOut = async () => {
    if (!confirm(t('providers.acct.signOutConfirm', { name: display }))) return
    setSigningOut(true)
    const r = await signOut(provider, e.accountId).catch(() => null)
    const b = (await r?.json().catch(() => null)) as { ok?: boolean; code?: string } | null
    setSigningOut(false)
    if (!b?.ok) setErr(b?.code ?? 'failed')
    else setErr(null)
  }
  const sendCode = async (ev: FormEvent) => {
    ev.preventDefault()
    if (code.trim() && (await run({ code }))) setCode('')
  }
  if (!SIGN_IN.includes(provider)) {
    const env = ACCOUNT_ENV[provider]
    const login = LOGIN_CMD[provider]
    const cmd = login && (e.folder && env ? termCmd(env, e.folder, login) : login)
    return (
      <Field title={t('providers.account')}
        desc={<span role="status">{signedIn ? t('providers.acct.signedIn') : cmd ? t('providers.acct.terminal') : t('providers.acct.noInApp')}</span>}
        sub={
          <>
            {cmd && !signedIn && <TerminalLogin cmd={cmd} />}
            {err && <p className="pop-error prov-err" role="alert">{t(errorKey(err))}</p>}
          </>
        }>
        {signedIn && SIGN_OUT.includes(provider) && (
          <button type="button" className="btn ghost" data-testid="acc-signout" disabled={signingOut} onClick={() => void doSignOut()}>
            {t(signingOut ? 'providers.acct.signingOut' : 'providers.acct.signOut')}
          </button>
        )}
      </Field>
    )
  }
  const desc = active ? (url || userCode ? t('providers.acct.browser') : t('providers.acct.starting'))
    : signedIn ? (e.plan ? t('providers.st.authenticatedAs', { label: e.plan }) : t('providers.acct.signedIn')) : t('providers.acct.signInOn')
  return (
    <Field title={t('providers.account')} desc={<span role="status">{desc}</span>} sub={
      <>
        {userCode && (
          <p className="prov-code-line" data-testid="acc-signing">
            {t('providers.acct.enterCode')} <code className="m365-code" data-testid="acc-device-code">{userCode}</code> {t('providers.acct.inBrowser')}
          </p>
        )}
        {active && !userCode && url && (
          <form className="prov-callback" onSubmit={sendCode} data-testid="acc-signing">
            <label>
              {t('acc.codePh')}
              <input className="set-text" value={code} autoComplete="off" maxLength={16_384} onChange={(ev) => setCode(ev.target.value)} />
            </label>
            <button className="btn" type="submit" disabled={pending || !code.trim()}>{t('providers.acct.continue')}</button>
          </form>
        )}
        {err && <p className="pop-error prov-err" role="alert">{t(errorKey(err))}</p>}
      </>
    }>
      {url && (
        <>
          <a className="btn" href={url} target="_blank" rel="noreferrer noopener" data-testid="acc-device-link">{t('providers.acct.openBrowser')}</a>
          <button type="button" className="icon-btn" aria-label={t('providers.acct.copyLink')} title={t('providers.acct.copyLink')} onClick={() => void copy(url)}>
            <CopyIcon size={14} />
          </button>
        </>
      )}
      {active ? (
        <button type="button" className="btn ghost" disabled={pending} onClick={() => void run({ cancel: true })}>{t('common.cancel')}</button>
      ) : (
        <>
          <button type="button" className="btn" data-testid="acc-signin" disabled={pending || signingOut || !e.enabled} onClick={() => void run()}>
            {t(signedIn ? 'providers.acct.change' : err ? 'providers.acct.retry' : 'providers.acct.signIn')}
          </button>
          {signedIn && (
            <button type="button" className="btn ghost" data-testid="acc-signout" disabled={pending || signingOut} onClick={() => void doSignOut()}>
              {t(signingOut ? 'providers.acct.signingOut' : 'providers.acct.signOut')}
            </button>
          )}
        </>
      )}
    </Field>
  )
}

// CLIs with no hidden sign-in: their own login, pointed at the account's folder, pasted in a terminal.
const termCmd = (env: string, folder: string, login: string) => navigator.userAgent.includes('Windows')
  ? `$env:${env}="${folder}"; ${login}` : `${env}="${folder}" ${login}`
function TerminalLogin({ cmd }: { cmd: string }) {
  const t = useT()
  const [done, setDone] = useState(false)
  return (
    <div className="prov-adv-cmd prov-term" data-testid="acc-term">
      <code>{cmd}</code>
      <button type="button" className="btn" onClick={() => void copy(cmd).then(setDone)}>{t(done ? 'acc.copied' : 'acc.copy')}</button>
    </div>
  )
}

function ApiEditor({ e, onRemoved }: { e: Extract<Entry, { kind: 'api' }>; onRemoved(): void }) {
  const t = useT()
  const [label, setLabel] = useState(e.agent.name)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    setLabel(e.agent.name)
  }, [e.agent.id, e.agent.name])
  const rename = async () => {
    const trimmed = label.trim()
    if (!trimmed || trimmed === e.agent.name) return setLabel(e.agent.name)
    const r = await command('agent.update', { agentId: e.agent.id, name: trimmed })
    setErr(r?.ok ? null : r?.code ?? 'offline')
  }
  const change = async (k: 'endpoint' | 'model', el: HTMLInputElement) => {
    const v = el.value.trim()
    if (v === (e.agent[k] ?? '')) return
    if (!v || !el.checkValidity()) return void (el.value = e.agent[k] ?? '')
    const r = await command('agent.update', { agentId: e.agent.id, [k]: v })
    setErr(r?.ok ? null : r?.code ?? 'offline')
  }
  const [newKey, setNewKey] = useState('')
  const replaceKey = async () => {
    if (!newKey.trim()) return
    const r = await postJson('/api/keys', { agentId: e.agent.id, key: newKey })
    setErr(r.code)
    if (!r.code) setNewKey(''), toast({ key: 'api.keySaved' })
  }
  const remove = async () => {
    if (!confirm(t('providers.deleteConfirm', { name: e.agent.name }))) return
    const r = await command('agent.archive', { agentId: e.agent.id, archived: true })
    if (r?.ok) {
      await postJson('/api/keys', { agentId: e.agent.id, key: null }).catch(() => null)
      setErr(null)
      onRemoved()
    } else {
      setErr(r?.code ?? 'offline')
    }
  }
  return (
    <Section title={e.agent.name} icon={<Mark provider="openai" color={null} />} actions={
      <button type="button" className="icon-btn prov-danger" data-testid="acc-delete" aria-label={t('providers.delete', { name: e.agent.name })}
        title={t('providers.delete', { name: e.agent.name })} onClick={() => void remove()}>
        <TrashIcon size={14} />
      </button>
    }>
      <Field title={t('providers.status')} desc={<span className="prov-status">{t('api.saved')}</span>} />
      <Field title={t('providers.displayName')}>
        <input className="set-text prov-name-input" value={label} maxLength={60} spellCheck={false}
          aria-label={t('providers.displayName')} data-testid="acc-rename"
          onChange={(ev) => setLabel(ev.target.value)} onBlur={() => void rename()}
          onKeyDown={(ev) => (ev.key === 'Enter' ? ev.currentTarget.blur() : ev.key === 'Escape' && setLabel(e.agent.name))} />
      </Field>
      {(['endpoint', 'model'] as const).map((k) => (
        <Field key={k} title={t(k === 'endpoint' ? 'api.base' : 'api.model')}>
          <input key={e.agent[k] ?? ''} className="set-text prov-name-input" type={k === 'endpoint' ? 'url' : 'text'} defaultValue={e.agent[k] ?? ''} spellCheck={false}
            aria-label={t(k === 'endpoint' ? 'api.base' : 'api.model')} data-testid={`api-${k}`} onBlur={(ev) => void change(k, ev.currentTarget)}
            onKeyDown={(ev) => { if (ev.key === 'Enter') ev.currentTarget.blur() }} />
        </Field>
      ))}
      <Field title={t('api.newKey')} desc={t('api.newKeyHint')}>
        <form className="prov-key" onSubmit={(ev) => (ev.preventDefault(), void replaceKey())}>
          <input className="set-text prov-name-input" type="password" autoComplete="off" value={newKey} aria-label={t('api.newKey')} data-testid="api-new-key" onChange={(ev) => setNewKey(ev.target.value)} />
          {newKey.trim() && <button type="submit" className="btn" data-testid="api-save-key">{t('common.save')}</button>}
        </form>
      </Field>
      {err && <p className="pop-error prov-err" role="alert">{t(errorKey(err))}</p>}
    </Section>
  )
}

// "Conexões por API": any OpenAI-compatible endpoint as an agent of its own (provider openai). The key goes in once to
// /api/keys and is never read back.
const PRESETS = [
  { id: 'openrouter', name: 'OpenRouter', base: 'https://openrouter.ai/api/v1', model: 'openrouter/auto', key: true },
  { id: 'groq', name: 'Groq', base: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', key: true },
  { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1', model: 'deepseek-chat', key: true },
  { id: 'mistral', name: 'Mistral', base: 'https://api.mistral.ai/v1', model: 'mistral-large-latest', key: true },
  { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', key: true },
  { id: 'ollama', name: 'Ollama', base: 'http://127.0.0.1:11434/v1', model: 'llama3.2', key: false },
  { id: 'lmstudio', name: 'LM Studio', base: 'http://127.0.0.1:1234/v1', model: '', key: false },
  { id: 'custom', name: '', base: '', model: '', key: true },
] as const
type Preset = (typeof PRESETS)[number]

/** production's AddProviderInstanceDialog, in the detail column: pick a provider (a CLI for another account, or an API
 *  connection from a quick preset), then its label or endpoint, then add it (a CLI with in-app sign-in goes straight to it). */
function AddProvider({ initial, done }: { initial: ProviderId | 'api' | null; done(selectKey: string | null): void }) {
  const t = useT()
  const s = useEngineState()
  const clis = (s?.providers ?? []).filter((p) => p.found && p.id !== 'openai' && ACCOUNT_ENV[p.id])
  const [choice, setChoice] = useState<ProviderId | 'api'>(initial ?? clis[0]?.id ?? 'api')
  const [step, setStep] = useState(initial && initial !== 'api' ? 1 : 0)
  const [preset, setPreset] = useState<Preset | null>(null)
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ids = useRef<Partial<Record<ProviderId, string>>>({}) // the button again finishes the same one
  const pickPreset = (p: Preset) => (setChoice('api'), setPreset(p), setStep(1))
  const create = async () => {
    if (choice === 'api') return
    setBusy(true)
    const accountId = (ids.current[choice] ??= crypto.randomUUID())
    const r = await command('account.create', { accountId, provider: choice, label })
    setBusy(false)
    if (!r?.ok && r?.code !== 'exists') return setErr(r?.code ?? 'offline')
    if (SIGN_IN.includes(choice)) void signIn(choice, accountId) // a new folder has no login yet: straight to the sign-in
    done(accountId)
  }
  const back = () => (step === 0 ? done(null) : (setStep(0), setPreset(null), setErr(null)))
  return (
    <section className="prov-sec prov-addp" data-testid="acc-new">
      <header className="prov-sec-head prov-addp-head">
        <div>
          <h3 className="prov-sec-title">{t('providers.add')}</h3>
          <p className="row-desc">{t('providers.addDesc')}</p>
        </div>
      </header>
      {step === 0 ? (
        <div className="prov-addp-body">
          <p className="prov-addp-label" id="prov-add-driver">{t('providers.provider')}</p>
          <div className="prov-options" role="radiogroup" aria-labelledby="prov-add-driver">
            {clis.map((p) => (
              <button key={p.id} type="button" role="radio" aria-checked={choice === p.id} className="prov-option" data-testid={`prov-option-${p.id}`}
                onClick={() => setChoice(p.id)}>
                <ProviderMark provider={p.id} size={18} />
                <span>{name(p.id)}</span>
              </button>
            ))}
            <button type="button" role="radio" aria-checked={choice === 'api'} className="prov-option" data-testid="prov-option-api" onClick={() => setChoice('api')}>
              <ProviderMark provider="openai" size={18} />
              <span>{t('api.title')}</span>
            </button>
          </div>
          <div className="prov-presets" data-testid="api-card">
            <p className="prov-addp-label">{t('providers.presets')}</p>
            <div className="api-presets">
              {PRESETS.map((p) => (
                <button key={p.id} type="button" className="btn prov-preset" data-testid={`api-preset-${p.id}`} onClick={() => pickPreset(p)}>
                  {p.id === 'custom' ? <><PlusIcon size={14} />{t('api.custom')}</> : p.name}
                </button>
              ))}
            </div>
          </div>
          <div className="prov-addp-foot">
            <button type="button" className="btn ghost" data-testid="providers-add-cancel" onClick={back}>{t('common.cancel')}</button>
            <button type="button" className="btn primary" data-testid="providers-add-next"
              onClick={() => (choice === 'api' ? pickPreset(PRESETS[PRESETS.length - 1]!) : setStep(1))}>
              {t('providers.next')}
            </button>
          </div>
        </div>
      ) : choice === 'api' && preset ? (
        <ApiForm preset={preset} back={back} done={(agentId) => done(`api:${agentId}`)} />
      ) : choice !== 'api' ? (
        <form className="prov-addp-body" onSubmit={(ev: FormEvent) => (ev.preventDefault(), void once('account', create))}>
          <Field title={t('providers.label')} desc={t('providers.labelDesc')}>
            <input autoFocus required className="set-text" value={label} maxLength={60} placeholder={t('providers.labelPh')} aria-label={t('acc.label')}
              onChange={(ev) => setLabel(ev.target.value)} />
          </Field>
          {err && <p className="pop-error prov-err" role="alert">{t(errorKey(err))}</p>}
          <div className="prov-addp-foot">
            <button type="button" className="btn ghost" onClick={back}>{t('common.back')}</button>
            <button className="btn primary" type="submit" disabled={busy}>
              {t(busy ? 'providers.adding' : SIGN_IN.includes(choice) ? 'providers.toSignIn' : 'providers.addInstance')}
            </button>
          </div>
        </form>
      ) : null}
    </section>
  )
}

function ApiForm({ preset, back, done }: { preset: Preset; back(): void; done(agentId: string): void }) {
  const t = useT()
  const [f, setF] = useState({ name: preset.name, base: preset.base, model: preset.model, key: '' })
  const [err, setErr] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const set = (k: keyof typeof f) => (ev: { target: { value: string } }) => setF({ ...f, [k]: ev.target.value })
  const [agentId] = useState(() => crypto.randomUUID()) // the button again finishes this one
  const submit = async () => {
    setBusy(true)
    const r = await make('agent', { agentId, name: f.name.trim(), provider: 'openai', endpoint: f.base.trim(), model: f.model.trim() })
    if (!r?.ok) {
      setBusy(false)
      setErr(r?.code ?? 'offline')
      return
    }
    const unsaved = f.key.trim() ? (await postJson('/api/keys', { agentId, key: f.key })).code : null
    setBusy(false)
    if (unsaved) return setErr(unsaved)
    done(agentId)
  }
  return (
    <form className="prov-addp-body" onSubmit={(ev: FormEvent) => (ev.preventDefault(), void once('api', submit))} data-testid="api-form">
      <Field title={t('api.name')}>
        <input autoFocus required className="set-text" value={f.name} aria-label={t('api.name')} onChange={set('name')} />
      </Field>
      {preset.id === 'custom' && (
        <Field title={t('api.base')}>
          <input required type="url" className="set-text" value={f.base} placeholder="https://…/v1" aria-label={t('api.base')} onChange={set('base')} />
        </Field>
      )}
      <Field title={t('api.model')}>
        <input required className="set-text" value={f.model} aria-label={t('api.model')} onChange={set('model')} />
      </Field>
      {preset.key && (
        <Field title={t('api.key')} desc={preset.id === 'custom' ? t('api.keyOptional') : undefined}>
          <input type="password" required={preset.id !== 'custom'} autoComplete="off" className="set-text" value={f.key} aria-label={t('api.key')} onChange={set('key')} />
        </Field>
      )}
      {err && <p className="pop-error prov-err" role="alert">{t(errorKey(err))}</p>}
      <div className="prov-addp-foot">
        <button className="btn ghost" type="button" onClick={back}>{t('common.back')}</button>
        <button className="btn primary" type="submit" disabled={busy}>{t(busy ? 'providers.adding' : 'api.connect')}</button>
      </div>
    </form>
  )
}
