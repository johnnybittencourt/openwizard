// Configurações → Dados → Importar: brings projects, chats, notes, memory and routines from the previous app.
// Never modifies the source folder.
import { clockStyle } from '../../shared/chat/rows.js'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import {
  IMPORT_KINDS,
  type ImportCounts,
  type ImportDetect,
  type ImportExtras,
  type ImportKind,
  type ImportReport,
  type ImportStatus,
  type ImportStep,
} from '../../shared/import.js'
import { enc, getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { adoptAll } from './settingsStore.js'
import { Row } from './Settings.js'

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

export function ImportSettings() {
  const t = useT()
  const [detected, setDetected] = useState<ImportDetect | null>(null)
  const [folder, setFolder] = useState('')
  const [scanning, setScanning] = useState(false)
  const [status, setStatus] = useState<ImportStatus | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const wasRunning = useRef(false)

  const scan = async (customPath?: string) => {
    setScanning(true)
    setErr(null)
    const q = customPath?.trim() ? `?path=${enc(customPath.trim())}` : ''
    const r = await getJson<ImportDetect>(`/api/import/detect${q}`)
    setScanning(false)
    if (r.body) {
      setDetected(r.body)
      setFolder(r.body.path)
    } else {
      setErr(t('error.offline'))
    }
  }

  useEffect(() => {
    let alive = true
    void Promise.all([
      getJson<ImportDetect>('/api/import/detect'),
      getJson<ImportStatus>('/api/import/status'),
    ]).then(([d, st]) => {
      if (!alive) return
      if (d.body) {
        setDetected(d.body)
        setFolder(d.body.path)
      }
      if (st.body) {
        setStatus(st.body)
        wasRunning.current = st.body.phase === 'running'
      }
    })
    return () => {
      alive = false
    }
  }, [])

  // Poll status while an import is running in the background.
  const running = status?.phase === 'running'
  useEffect(() => {
    if (!running) return
    let alive = true
    const poll = async () => {
      const r = await getJson<ImportStatus>('/api/import/status')
      if (!alive || !r.body) return
      setStatus(r.body)
      if (r.body.phase !== 'running' && wasRunning.current) {
        wasRunning.current = false
        adoptAll(r.body.report?.settings)
        void scan(folder)
      }
    }
    const id = setInterval(() => void poll(), 400)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [running, folder])

  const onScanSubmit = (e: FormEvent) => {
    e.preventDefault()
    void scan(folder)
  }

  const startImport = async () => {
    if (running || !detected?.found) return
    setErr(null)
    const r = await postJson<ImportStatus>('/api/import/run', { path: detected.path })
    if (!r.body) {
      setErr(r.code ?? t('import.failed'))
      return
    }
    wasRunning.current = r.body.phase === 'running'
    setStatus(r.body)
  }

  const pct = status && status.total > 0 ? Math.min(100, Math.round((100 * status.done) / status.total)) : 0
  const stepText = status?.step ? t(STEP_LABEL[status.step]) : t('import.running')

  return (
    <>
      <p className="imp-safe" data-testid="import-safe-note">{t('import.safeNote')}</p>

      <div className="card">
        <Row title={t('import.sourceTitle')} desc={t('import.sourceDesc')}>
          <form className="imp-folder" onSubmit={onScanSubmit}>
            <input
              type="text"
              className="mem-input"
              data-testid="import-path"
              value={folder}
              placeholder={t('import.sourcePh')}
              aria-label={t('import.sourceTitle')}
              disabled={running}
              onChange={(e) => setFolder(e.target.value)}
            />
            <button className="btn" type="submit" disabled={running || scanning}>
              {scanning ? t('import.scanning') : t('import.scan')}
            </button>
          </form>
        </Row>

        <div className="imp-preview">
          {detected?.found ? (
            <>
              <div className="imp-counts" data-testid="import-counts">
                {COUNT_KEYS.map((k) => (
                  <div key={k} className="imp-count">
                    <span className="imp-count-n">{detected.counts[k]}</span>
                    <span className="muted">{t(KIND_LABEL[k])}</span>
                  </div>
                ))}
              </div>
              {detected.warnings.length > 0 && (
                <details className="imp-warn">
                  <summary>{t('import.warnings', { n: detected.warnings.length })}</summary>
                  <ul>
                    {detected.warnings.map((w, i) => <li key={i}>{w}</li>)}
                  </ul>
                </details>
              )}
              <div className="imp-actions">
                <button
                  type="button"
                  className="btn primary"
                  data-testid="import-run"
                  disabled={running || scanning}
                  onClick={() => void startImport()}
                >
                  {running ? t('import.running') : t('import.start')}
                </button>
              </div>
            </>
          ) : (
            <p className="muted imp-empty">{detected ? t('import.notFound') : t('common.loading')}</p>
          )}
        </div>
      </div>

      {running && status && (
        <div className="card imp-progress" data-testid="import-progress" role="status" aria-live="polite">
          <div className="imp-progress-head">
            <span>{stepText}</span>
            <span className="muted">{status.done} / {status.total}</span>
          </div>
          <div className="imp-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <div className="imp-fill" style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}

      {(err || status?.phase === 'error') && (
        <p className="pop-error imp-msg" role="alert">{err ?? status?.error ?? t('import.failed')}</p>
      )}

      {status?.report && <ReportView report={status.report} />}
    </>
  )
}

const EXTRA_LABEL: Partial<Record<keyof ImportExtras, Key>> = {
  accounts: 'import.extra.accounts',
  usage: 'import.extra.usage',
  prs: 'import.extra.prs',
  reviewGuides: 'import.extra.reviewGuides',
  checkpoints: 'import.extra.checkpoints',
  noteAttachments: 'import.extra.noteAttachments',
  noteVersions: 'import.extra.noteVersions',
  vaultProposals: 'import.extra.vaultProposals',
  settingsPrefs: 'import.extra.settingsPrefs',
  keybindings: 'import.extra.keybindings',
  routineNotify: 'import.extra.routineNotify',
}
// Copied so nothing is lost, but no screen reads them yet.
const KEPT_LABEL: Partial<Record<keyof ImportExtras, Key>> = { themes: 'import.extra.themes', peerEnvironments: 'import.extra.peerEnvironments' }

/** What came besides the counted kinds, and by name what did not. */
export function ImportOutcome({ report }: { report: ImportReport }) {
  const t = useT()
  const failed = IMPORT_KINDS.reduce((n, k) => n + report.kinds[k].failed, 0)
  const items = IMPORT_KINDS.flatMap((k) => report.kinds[k].reasons.filter((r) => r.failed).map((r) => ({ ...r, kind: k })))
  const list = (labels: Partial<Record<keyof ImportExtras, Key>>) =>
    (Object.keys(labels) as (keyof ImportExtras)[]).filter((k) => (report.extras?.[k] ?? 0) > 0).map((k) => t(labels[k]!, { n: report.extras![k]! })).join(', ')
  const also = list(EXTRA_LABEL)
  const kept = list(KEPT_LABEL)
  return (
    <div className="card imp-outcome" data-testid="import-outcome">
      <p className={failed ? 'imp-bad' : 'imp-ok'} role="status"><strong>{failed ? t('import.someMissing', { n: failed }) : t('import.allCame')}</strong></p>
      {items.length > 0 && (
        <ul data-testid="import-missing">
          {items.map((r, i) => <li key={i}>{t(KIND_LABEL[r.kind])}: <span className="imp-reason-item">{r.item}</span> — <span className="muted">{r.reason}</span></li>)}
        </ul>
      )}
      {report.warnings.length > 0 && (
        <details className="imp-warn" open={report.warnings.length <= 6}>
          <summary>{t('import.warnings', { n: report.warnings.length })}</summary>
          <ul>{report.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </details>
      )}
      {also && <p>{t('import.also', { list: also })}</p>}
      {kept && <p>{t('import.kept', { list: kept })}</p>}
      <p className="muted">{t('import.never')}</p>
    </div>
  )
}

function ReportView({ report }: { report: ImportReport }) {
  const t = useT()
  return (
    <section className="imp-report" data-testid="import-report">
      <div className="imp-report-head">
        <h3 className="group-title">{t('import.lastReport')}</h3>
        <span className="muted">{new Date(report.finishedAt).toLocaleString(undefined, { hour12: clockStyle.hour12 })}</span>
      </div>
      <ImportOutcome report={report} />
      <div className="imp-cards">
        {IMPORT_KINDS.map((kind) => {
          const r = report.kinds[kind]
          return (
            <div key={kind} className="card imp-card" data-testid={`import-card-${kind}`}>
              <div className="imp-card-title">{t(KIND_LABEL[kind])}</div>
              <div className="imp-card-stats">
                <span className="imp-stat imp-ok">{t('import.imported')}: <strong>{r.imported}</strong></span>
                {(r.reorganized ?? 0) > 0 && (
                  <span className="imp-stat imp-ok">{t('import.reorganized')}: <strong>{r.reorganized}</strong></span>
                )}
                <span className="imp-stat muted">{t('import.skipped')}: <strong>{r.skipped}</strong></span>
                <span className={r.failed > 0 ? 'imp-stat imp-bad' : 'imp-stat muted'}>{t('import.errors')}: <strong>{r.failed}</strong></span>
              </div>
              {r.reasons.length > 0 && (
                <details className="imp-reasons">
                  <summary>{t('import.reasons', { n: r.reasons.length })}</summary>
                  <ul>
                    {r.reasons.map((item, i) => (
                      <li key={i}>
                        <span className="imp-reason-item">{item.item}</span> — <span className="muted">{item.reason}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
