// "Atualizar tudo" dialog: lists the app, each installed provider CLI and each configured remote server
// with its own progress and result in one run. No polling timers: reuses the existing update checks.
import { useCallback, useEffect, useState } from 'react'
import { BRAND } from '../../shared/brand.js'
import { PROVIDER_UPDATE_URL } from '../../shared/providerUpdates.js'
import type { ProviderStatus } from '../../shared/views.js'
import { postJson } from './engine.js'
import { external } from './GitChip.js'
import { useT } from './i18n.js'
import { ExternalLinkIcon, ProviderMark, RefreshIcon, ServerIcon, WizardMark, XIcon } from './icons.js'
import type { DesktopUpdate, Env, EnvStatus } from './prefs.js'
import { name as providerName } from './status.js'
import { toast, useEngineState } from './store.js'
import { savePendingWhatsNew } from './WhatsNewDialog.js'
import './update.css'

export const providerUpdateAll = async (ids: readonly string[]): Promise<boolean> => {
  const rs = await Promise.all(ids.map((provider) => postJson('/api/providers/update', { provider })))
  return rs.every((r) => r.status === 200)
}

const fmtVersion = (version: string | null | undefined): string =>
  version ? (version.startsWith('v') ? version : `v${version}`) : ''

type ServerRow = {
  env: Env
  status: EnvStatus | 'checking'
}

export function UpdateEverythingDialog({
  open,
  onClose,
  desktopUpdate,
  checkingApp,
  onCheckApp,
}: {
  open: boolean
  onClose(): void
  desktopUpdate: DesktopUpdate
  checkingApp: boolean
  onCheckApp(): Promise<void>
}) {
  const t = useT()
  const s = useEngineState()
  const providers = (s?.providers ?? []).filter((p) => p.found && p.id !== 'openai')
  const appVersion = s?.engine.version ?? ''
  const [servers, setServers] = useState<ServerRow[]>([])
  const [checkingAll, setCheckingAll] = useState(false)
  const [runningAll, setRunningAll] = useState(false)

  const loadServers = useCallback(async () => {
    const envsApi = window.desktop?.envs
    if (!envsApi) return
    const list = await envsApi.list().catch(() => null)
    const remote = (list?.items ?? []).filter((e) => !e.shared)
    setServers(remote.map((env) => ({ env, status: 'checking' })))
    if (!envsApi.status || remote.length === 0) return
    const statuses = await Promise.all(
      remote.map(async (env) => ({
        id: env.id,
        status: (await envsApi.status!(env.id).catch((): EnvStatus => 'offline')) ?? 'offline',
      })),
    )
    const byId = new Map(statuses.map((x) => [x.id, x.status]))
    setServers(remote.map((env) => ({ env, status: byId.get(env.id) ?? 'offline' })))
  }, [])

  useEffect(() => {
    if (!open) return
    void loadServers()
  }, [open, loadServers])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [open, onClose])

  if (!open) return null

  const updatableProviders = providers.filter(
    (p) => p.latest && p.updateCommand && p.update?.status !== 'running',
  )
  const anyProviderRunning = providers.some((p) => p.update?.status === 'running')
  const appReady = desktopUpdate.state === 'downloaded'
  const appDownloading = desktopUpdate.state === 'downloading'
  const appAvailable = desktopUpdate.state === 'available'
  const appManual = desktopUpdate.state === 'downloaded' && !!desktopUpdate.manual
  const canUpdateAnything = updatableProviders.length > 0 || appReady
  const busy = runningAll || anyProviderRunning || appDownloading

  const installApp = () => {
    if (desktopUpdate.state !== 'downloaded') return
    if (desktopUpdate.notes) {
      savePendingWhatsNew({
        version: desktopUpdate.version,
        notes: desktopUpdate.notes,
        releasedAt: desktopUpdate.releasedAt,
      })
    }
    window.desktop?.installUpdate?.() // the shell asks first when an AI is working
  }

  const handleCheckAll = async () => {
    if (checkingAll || checkingApp) return
    setCheckingAll(true)
    const tasks: Promise<unknown>[] = [
      postJson('/api/providers/check-updates').catch(() => null),
      loadServers(),
    ]
    if (window.desktop?.checkUpdate) tasks.push(onCheckApp())
    await Promise.allSettled(tasks)
    setCheckingAll(false)
  }

  const handleUpdateAll = async () => {
    if (!canUpdateAnything || busy) return
    setRunningAll(true)
    try {
      if (updatableProviders.length > 0) {
        const ok = await providerUpdateAll(updatableProviders.map((p) => p.id))
        if (!ok) toast({ text: t('upd.prov.notStarted') })
      }
      if (appReady) {
        installApp()
      }
    } finally {
      setRunningAll(false)
    }
  }

  const appStatus = (): { text: string; tone: 'neutral' | 'amber' | 'green' | 'red' | 'running' } => {
    if (desktopUpdate.state === 'downloaded') {
      return { text: t('upd.all.ready', { version: fmtVersion(desktopUpdate.version) }), tone: 'green' }
    }
    if (desktopUpdate.state === 'downloading') {
      return { text: t('upd.all.downloading', { pct: desktopUpdate.percent }), tone: 'running' }
    }
    if (desktopUpdate.state === 'available') {
      return { text: t('upd.all.available', { version: fmtVersion(desktopUpdate.version) }), tone: 'amber' }
    }
    if (desktopUpdate.state === 'refused') return { text: t('upd.refused'), tone: 'red' }
    if (checkingApp || desktopUpdate.state === 'checking') {
      return { text: t('upd.checking'), tone: 'running' }
    }
    return { text: t('upd.all.upToDate'), tone: 'neutral' }
  }

  const providerRowStatus = (p: ProviderStatus): { text: string; tone: 'neutral' | 'amber' | 'green' | 'red' | 'running' } => {
    if (p.update?.status === 'running') return { text: t('upd.all.updating'), tone: 'running' }
    if (p.update?.status === 'failed') return { text: t('upd.all.failed'), tone: 'red' }
    if (p.update?.status === 'unchanged') return { text: t('upd.all.unchanged'), tone: 'amber' }
    if (p.update?.status === 'succeeded' && !p.latest) return { text: t('upd.all.updated'), tone: 'green' }
    if (p.latest) return { text: t('upd.all.available', { version: fmtVersion(p.latest) }), tone: 'amber' }
    return { text: t('upd.all.upToDate'), tone: 'neutral' }
  }

  const appSt = appStatus()

  return (
    <div
      className="updn-backdrop"
      data-testid="update-everything-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="update-everything-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="updn-modal">
        <header className="updn-modal-head">
          <div>
            <h2 id="update-everything-title" className="updn-modal-title">
              {t('upd.all.title')}
            </h2>
            <p className="updn-modal-sub">{t('upd.all.desc')}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('upd.all.close')}
            onClick={onClose}
          >
            <XIcon size={15} />
          </button>
        </header>

        <div className="updn-modal-body">
          {/* App section */}
          <section className="updn-sec">
            <h3 className="updn-sec-title">{t('upd.all.sectionApp')}</h3>
            <div className="updn-list">
              <div className="updn-row" data-testid="update-row-app">
                <span className="updn-row-icon">
                  <WizardMark size={15} />
                </span>
                <div className="updn-row-main">
                  <div className="updn-row-name">
                    {BRAND.name}
                    {appVersion && <span className="updn-row-ver">{fmtVersion(appVersion)}</span>}
                  </div>
                  {(appReady || appAvailable || appDownloading) && (
                    <div className="updn-row-meta">{t('upd.all.restartsLast')}</div>
                  )}
                  {desktopUpdate.state === 'refused' && (
                    <div className="updn-row-err">{t(`upd.refused.${desktopUpdate.reason}`, { version: desktopUpdate.version })}</div>
                  )}
                </div>
                <div className="updn-row-end">
                  <span className="updn-badge" data-tone={appSt.tone}>
                    {appSt.tone === 'running' && <span className="updn-ring updn-spin" style={{ width: 11, height: 11 }} aria-hidden="true" />}
                    {appSt.text}
                  </span>
                  {appReady && window.desktop?.installUpdate && (
                    <button
                      type="button"
                      className="btn updn-row-btn"
                      data-testid="update-app-restart"
                      onClick={installApp}
                    >
                      {t(appManual ? 'upd.app.download' : 'upd.all.restartNow')}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* Providers section */}
          {providers.length > 0 && (
            <section className="updn-sec">
              <h3 className="updn-sec-title">{t('upd.all.sectionProviders')}</h3>
              <div className="updn-list">
                {providers.map((p) => {
                  const st = providerRowStatus(p)
                  const helpUrl = p.updateUrl ?? PROVIDER_UPDATE_URL[p.id] ?? null
                  return (
                    <div key={p.id} className="updn-row" data-testid={`update-row-provider-${p.id}`}>
                      <span className="updn-row-icon">
                        <ProviderMark provider={p.id} size={15} />
                      </span>
                      <div className="updn-row-main">
                        <div className="updn-row-name">
                          {providerName(p.id)}
                          {p.version && <span className="updn-row-ver">{fmtVersion(p.version)}</span>}
                        </div>
                        {p.update?.status === 'failed' && p.update.message && (
                          <div className="updn-row-err">{p.update.message}</div>
                        )}
                      </div>
                      <div className="updn-row-end">
                        <span className="updn-badge" data-tone={st.tone}>
                          {st.tone === 'running' && <span className="updn-ring updn-spin" style={{ width: 11, height: 11 }} aria-hidden="true" />}
                          {st.text}
                        </span>
                        {p.latest && !p.updateCommand && helpUrl && (
                          <a
                            className="updn-ext"
                            href={helpUrl}
                            onClick={(e) => {
                              e.preventDefault()
                              external(helpUrl)
                            }}
                          >
                            {t('upd.prov.howTo')}
                            <ExternalLinkIcon size={11} />
                          </a>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* Servers section */}
          {servers.length > 0 && (
            <section className="updn-sec">
              <h3 className="updn-sec-title">{t('upd.all.sectionServers')}</h3>
              <div className="updn-list">
                {servers.map(({ env, status }) => {
                  const tone =
                    status === 'online' ? 'green'
                    : status === 'checking' ? 'running'
                    : status === 'unpaired' ? 'amber'
                    : 'red'
                  const label =
                    status === 'online' ? t('upd.all.serverOnline')
                    : status === 'checking' ? t('upd.all.serverChecking')
                    : status === 'unpaired' ? t('upd.all.serverUnpaired')
                    : t('upd.all.serverOffline')
                  return (
                    <div key={env.id} className="updn-row" data-testid={`update-row-server-${env.id}`}>
                      <span className="updn-row-icon">
                        <ServerIcon size={15} />
                      </span>
                      <div className="updn-row-main">
                        <div className="updn-row-name">{env.name}</div>
                        <div className="updn-row-meta">{t('upd.all.serverNote')}</div>
                      </div>
                      <div className="updn-row-end">
                        <span className="updn-badge" data-tone={tone}>
                          {tone === 'running' && <span className="updn-ring updn-spin" style={{ width: 11, height: 11 }} aria-hidden="true" />}
                          {label}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            </section>
          )}
        </div>

        <footer className="updn-modal-foot">
          <button
            type="button"
            className="btn ghost"
            data-testid="update-check-all"
            disabled={checkingAll || checkingApp || busy}
            onClick={() => void handleCheckAll()}
          >
            <RefreshIcon size={13} />
            {t(checkingAll || checkingApp ? 'upd.checking' : 'upd.all.checkNow')}
          </button>
          <div className="updn-modal-foot-right">
            <button type="button" className="btn" onClick={onClose}>
              {t('upd.all.close')}
            </button>
            {canUpdateAnything && (
              <button
                type="button"
                className="btn primary"
                data-testid="update-everything-run"
                disabled={busy}
                onClick={() => void handleUpdateAll()}
              >
                {t(busy ? 'upd.all.running' : 'upd.all.action')}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  )
}
