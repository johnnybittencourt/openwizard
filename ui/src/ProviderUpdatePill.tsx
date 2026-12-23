// The sidebar's provider update strip: "a newer version of Claude exists" with an Update button when safe (or "Como atualizar"
// when the installation cannot be updated in-app), then the run's progress and how it ended. Uses the shared UpdateNotice.
import { useEffect, useMemo, useRef, useState } from 'react'
import { providerPill } from '../../shared/providerUpdates.js'
import { postJson } from './engine.js'
import { useT } from './i18n.js'
import { name } from './status.js'
import { toast, useEngineState } from './store.js'
import { UpdateNotice, type UpdateNoticeState } from './UpdateNotice.js'

export const providerUpdateAll = async (ids: readonly string[]): Promise<boolean> => {
  const rs = await Promise.all(ids.map((provider) => postJson('/api/providers/update', { provider })))
  return rs.every((r) => r.status === 200)
}

// "Nova versão" closed per version survives restarts; the other states are news of this window only
const SEEN = 'ow.provUpdate.dismissed'
const savedDismissed = (): Set<string> => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(SEEN) ?? '[]')
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

export function ProviderUpdatePill() {
  const t = useT()
  const providers = useEngineState()?.providers
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(savedDismissed)
  const dismiss = (key: string) => {
    setDismissed((d) => new Set(d).add(key))
    if (key.startsWith('available:')) localStorage.setItem(SEEN, JSON.stringify([...savedDismissed().add(key)].filter((k) => k.startsWith('available:')).slice(-20)))
  }
  // What finished before this window opened is not news.
  const opened = useRef<number | null>(null)
  if (opened.current === null && providers) opened.current = Math.max(0, ...providers.map((p) => p.update?.finishedAt ?? 0))
  const view = useMemo(() => (providers ? providerPill(providers, name, { visibleAfter: opened.current ?? 0, dismissed }) : null), [providers, dismissed])
  const key = view?.key
  const ms = view?.autoDismissMs
  useEffect(() => {
    if (!key || !ms) return
    const timer = setTimeout(() => setDismissed((d) => new Set(d).add(key)), ms)
    return () => {
      clearTimeout(timer)
    }
  }, [key, ms])
  if (!view) return null

  const state: UpdateNoticeState =
    view.tone === 'loading' ? 'running'
    : view.tone === 'error' ? 'failed'
    : view.tone === 'success' ? 'done'
    : view.key.startsWith('unchanged:') ? 'unchanged'
    : 'available'

  const run = async () => {
    if (!(await providerUpdateAll(view.updatable))) toast({ text: t('upd.prov.notStarted') })
  }

  const canAct = state !== 'running' && state !== 'done' && view.updatable.length > 0
  const retry = state === 'failed' || state === 'unchanged'

  return (
    <UpdateNotice
      variant="strip"
      state={state}
      label={t(view.title, view.vars)}
      title={view.detail ?? t('upd.prov.open')}
      href="#/configuracoes/provedores"
      testid="provider-update-pill"
      action={
        canAct
          ? {
              label: t(retry ? 'common.retry' : 'upd.prov.run'),
              title: t('upd.prov.runTip'),
              onClick: () => void run(),
              primary: true,
              testid: 'provider-update-run',
            }
          : undefined
      }
      secondaryLink={
        !canAct && state === 'available' && view.helpUrl
          ? {
              label: t('upd.prov.howTo'),
              href: view.helpUrl,
              external: true,
            }
          : undefined
      }
      onDismiss={view.dismissible ? () => dismiss(view.key) : undefined}
      dismissLabel={t('upd.prov.dismiss')}
      notes={view.detail ? { title: t(view.title, view.vars), items: [view.detail] } : undefined}
    />
  )
}
