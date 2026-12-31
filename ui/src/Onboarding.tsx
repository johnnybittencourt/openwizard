// First run: brings the previous version's data when there is any, and shows nothing otherwise. Shown once per install.
import { useEffect, useRef, useState } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { Key } from '../../shared/i18n/index.js'
import {
  IMPORT_KINDS,
  importProgressPercent,
  shouldAutoImport,
  type ImportCounts,
  type ImportDetect,
  type ImportKind,
  type ImportStatus,
  type ImportStep,
} from '../../shared/import.js'
import { getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { WizardMark } from './icons.js'
import { adoptAll } from './settingsStore.js'
import { LanguageSelect } from './Settings.js'
import { ImportOutcome } from './ImportSettings.js'
import './onboarding.css'

const KEY = `${BRAND.id}.onboarded`
const done = () => {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return true // no storage: never nag on every launch
  }
}
export const ONBOARDING_DONE_EVENT = 'openwizard:onboarding-done'
/** `fresh`: a first run with nothing to bring, where release notes would be news of nothing. */
const finish = (fresh = false) => {
  try {
    localStorage.setItem(KEY, '1')
  } catch {}
  dispatchEvent(new CustomEvent(ONBOARDING_DONE_EVENT, { detail: { fresh } }))
}

const COUNT_KEYS: readonly (keyof ImportCounts)[] = [
  'projects',
  'chats',
  'messages',
  'attachments',
  'notes',
  'cards',
  'memory',
  'routines',
]

const KIND_LABEL: Record<ImportKind, Key> = {
  projects: 'import.kind.projects',
  agents: 'import.kind.agents',
  chats: 'import.kind.chats',
  messages: 'import.kind.messages',
  attachments: 'import.kind.attachments',
  notes: 'import.kind.notes',
  cards: 'import.kind.cards',
  memory: 'import.kind.memory',
  routines: 'import.kind.routines',
}

const STEP_LABEL: Record<Exclude<ImportStep, ''>, Key> = {
  snapshot: 'import.step.snapshot',
  projects: 'import.step.projects',
  agents: 'import.step.agents',
  chats: 'import.step.chats',
  notes: 'import.step.notes',
  memory: 'import.step.memory',
  routines: 'import.step.routines',
  settings: 'import.step.settings',
}

export function Onboarding() {
  const t = useT()
  const [open, setOpen] = useState(() => !done())
  const [detected, setDetected] = useState<ImportDetect | null>(null)
  const [showImport, setShowImport] = useState(false)
  const [importStatus, setImportStatus] = useState<ImportStatus | null>(null)
  const [importErr, setImportErr] = useState<string | null>(null)
  const interacted = useRef(false)
  const autoStarted = useRef(false)

  useEffect(() => {
    if (!open) return
    let alive = true
    void Promise.all([
      getJson<ImportDetect>('/api/import/detect'),
      getJson<ImportStatus>('/api/import/status'),
    ]).then(async ([d, st]) => {
      if (!alive || !d.body) return
      const currentStatus = st.body ?? null
      if (currentStatus && currentStatus.phase !== 'idle') {
        setImportStatus(currentStatus)
      }
      if (currentStatus?.phase === 'running' && d.body.found && !interacted.current) {
        setDetected(d.body)
        setShowImport(true)
        return
      }
      if (shouldAutoImport(d.body, currentStatus, interacted.current) && !autoStarted.current) {
        autoStarted.current = true
        setDetected(d.body)
        setShowImport(true)
        setImportStatus({ phase: 'running', step: 'snapshot', done: 0, total: 1 })
        const r = await postJson<ImportStatus>('/api/import/run', { path: d.body.path })
        if (!alive) return
        if (r.body) {
          setImportStatus(r.body)
        } else if (r.code === 'already_running') {
          const live = await getJson<ImportStatus>('/api/import/status')
          if (alive && live.body) setImportStatus(live.body)
        } else {
          setImportStatus(null)
          setImportErr(r.code ?? 'failed')
        }
        return
      }
      if (currentStatus?.phase === 'error' && d.body.found && !d.body.importedBefore) {
        setDetected(d.body)
        setShowImport(true)
        return
      }
      // A warning with nothing found is data that could not be read now: look again on the next start.
      if (autoStarted.current || (!d.body.found && d.body.warnings.length)) return
      finish(!d.body.importedBefore)
      setOpen(false)
    })
    return () => {
      alive = false
    }
  }, [open])

  const importing = importStatus?.phase === 'running'
  useEffect(() => {
    if (!importing) return
    let alive = true
    const id = setInterval(() => {
      void getJson<ImportStatus>('/api/import/status').then((r) => {
        if (!alive || !r.body) return
        setImportStatus(r.body)
        if (r.body.phase === 'done') {
          adoptAll(r.body.report?.settings)
        }
      })
    }, 400)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [importing])

  if (!open || !showImport || !detected) return null

  const close = () => (finish(), setOpen(false))
  const canRetry = !importing && importStatus?.phase !== 'done' && (!!importErr || importStatus?.phase === 'error' || !autoStarted.current)

  const startImport = async () => {
    if (importing) return
    interacted.current = true
    setImportErr(null)
    const r = await postJson<ImportStatus>('/api/import/run', { path: detected.path })
    if (!r.body) {
      if (r.code === 'already_running') {
        const live = await getJson<ImportStatus>('/api/import/status')
        if (live.body) {
          setImportStatus(live.body)
          return
        }
      }
      setImportErr(r.code ?? 'failed')
      return
    }
    setImportStatus(r.body)
  }

  const pct = importProgressPercent(importStatus)
  const reportTotals = importStatus?.report
    ? IMPORT_KINDS.reduce(
        (acc, k) => {
          const kr = importStatus.report!.kinds[k]
          return { imported: acc.imported + kr.imported, skipped: acc.skipped + kr.skipped, failed: acc.failed + kr.failed }
        },
        { imported: 0, skipped: 0, failed: 0 },
      )
    : null

  return (
    <div className="onb-scrim">
      <div className="onb card" role="dialog" aria-label={t('import.onbTitle')} data-testid="onboarding">
        <header className="onb-head">
          <WizardMark size={22} />
          <span className="onb-brand">{BRAND.name}</span>
          <span className="rt-gap" />
          <LanguageSelect quiet />
        </header>
        <section className="onb-body" data-testid="onb-import">
          <p className="onb-kicker">{t('import.onbKicker')}</p>
          <h2 className="onb-title">{t('import.onbTitle')}</h2>
          <p className="muted">{t('import.safeNote')}</p>
          <div className="onb-import-counts">
            {COUNT_KEYS.filter((k) => detected.counts[k] > 0).map((k) => (
              <div key={k} className="onb-import-stat">
                <strong>{detected.counts[k]}</strong>
                <span className="muted">{t(KIND_LABEL[k])}</span>
              </div>
            ))}
          </div>
          {importing && importStatus && (
            <div className="onb-import-prog" role="status" aria-live="polite">
              <div className="imp-progress-head">
                <span>{importStatus.step ? t(STEP_LABEL[importStatus.step]) : t('import.running')}</span>
                <span className="muted">{importStatus.done} / {importStatus.total}</span>
              </div>
              <div className="imp-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                <div className="imp-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}
          {importStatus?.phase === 'done' && reportTotals && (
            <p className="onb-import-done" role="status">
              {t('import.done')} {t('import.doneSummary', reportTotals)}
            </p>
          )}
          {importStatus?.phase === 'done' && importStatus.report && <ImportOutcome report={importStatus.report} />}
          {(importErr || importStatus?.phase === 'error') && (
            <p className="pop-error" role="alert">
              {importErr && importErr !== 'failed' ? importErr : importStatus?.error ?? t('import.failed')}
            </p>
          )}
          {canRetry && (
            <div className="onb-import-acts">
              <button type="button" className="btn primary" data-testid="onb-import-now" onClick={() => void startImport()}>
                {importErr || importStatus?.phase === 'error' ? t('common.retry') : t('import.now')}
              </button>
              <button type="button" className="btn" data-testid="onb-import-skip" onClick={close}>
                {t('import.notNow')}
              </button>
            </div>
          )}
        </section>
        {!canRetry && (
          <footer className="onb-foot">
            {importing && <button type="button" className="link-btn" data-testid="onb-skip" onClick={close}>{t('onb.later')}</button>}
            <span className="rt-gap" />
            <button type="button" className="btn primary" data-testid="onb-next" disabled={importing} onClick={close}>{t('onb.start')}</button>
          </footer>
        )}
      </div>
    </div>
  )
}
