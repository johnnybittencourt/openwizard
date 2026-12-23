// Configurações → Manutenção → Backup: automatic copies (on/off, folder, how many), then Cópias with "Fazer backup agora" and
// the copies as a table (date, Automático/Manual, size, Restaurar) as in production. A restore runs at the next start (the
// current data is copied first, so a restore can be undone).
import { clockStyle } from '../../shared/chat/rows.js'
import { useEffect, useState } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { ptBR } from '../../shared/i18n/pt-BR.js'
import { api, getJson } from './engine.js'
import { useT } from './i18n.js'
import { SelectMenu } from './SelectMenu.js'
import { Row, Switch } from './Settings.js'

type Info = { name: string; createdAt: number; appVersion: string; reason: 'daily' | 'manual' | 'before-update' | 'before-restore'; bytes: number }
type View = { settings: { enabled: boolean; folder: string; keep: number }; root: string; backups: Info[]; pending: string | null; problem: string | null }
const size = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b > 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.max(1, Math.round(b / 1e3))} KB`)
const KEEP = ['3', '7', '14', '30'] as const

export function Backups() {
  const t = useT()
  const [v, setV] = useState<View | null>(null)
  const [folder, setFolder] = useState<string | null>(null) // being typed; null shows the saved one
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => void getJson<View>('/api/backups').then((r) => setV(r.body)), [])
  const act = async (body: Record<string, unknown>) => {
    setBusy(true)
    try {
      const r = await api('/api/backups', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const b = (await r.json()) as View & { error?: string }
      if (!r.ok) return setErr(b.error ?? 'error')
      setErr(null)
      setV(b)
      setFolder(null)
    } catch {
      setErr('offline')
    } finally {
      setBusy(false)
    }
  }
  const errText = (code: string) => {
    const key = `backup.err.${code}`
    return t(key in ptBR ? (key as Key) : code === 'offline' ? 'error.offline' : 'backup.err.failed')
  }
  if (!v) return <p className="muted">{t('common.loading')}</p>
  return (
    <div className="card">
      <Row searchId="backupAuto" title={t('backup.auto.title')} desc={t('backup.auto.desc')}>
        <Switch testid="backup-auto" label={t('backup.auto.title')} on={v.settings.enabled} onChange={(enabled) => void act({ action: 'settings', enabled })} />
      </Row>
      <Row searchId="backupFolder" title={t('backup.folder.title')} desc={t('backup.folder.desc')}>
        <form className="backup-folder" onSubmit={(e) => (e.preventDefault(), void act({ action: 'settings', folder: folder ?? '' }))}>
          <input value={folder ?? v.settings.folder} placeholder={v.root} aria-label={t('backup.folder.title')} onChange={(e) => setFolder(e.target.value)} />
          {folder !== null && <button className="btn" type="submit" disabled={busy}>{t('brain.save')}</button>}
        </form>
      </Row>
      <Row searchId="backupKeep" title={t('backup.keep.title')} desc={t('backup.keep.desc')}>
        <SelectMenu<string> testid="backup-keep" label={t('backup.keep.title')} value={String(v.settings.keep)} align="right" width={120}
          options={[...new Set([...KEEP, String(v.settings.keep)])].sort((a, b) => Number(a) - Number(b)).map((n) => ({ value: n, label: n }))} onChange={(n) => void act({ action: 'settings', keep: Number(n) })} />
      </Row>
      <div className="backup-copies">
        <div className="backup-head">
          <div className="row-text">
            <div className="row-title">{t('backup.list')}</div>
            <div className="row-desc">{t('sp.backup.copiesDesc')}</div>
          </div>
          <button className="btn primary" type="button" data-testid="backup-now" disabled={busy} onClick={() => void act({ action: 'now' })}>
            {busy ? t('backup.working') : t('backup.now')}
          </button>
        </div>
        {(err ?? v.problem) && <p className="pop-error" role="alert" data-testid="backup-error">{errText(err ?? v.problem!)}</p>}
        {v.pending && (
          <p className="backup-pending" role="status">
            {t('backup.pending', { name: v.pending })} <button className="btn" type="button" onClick={() => void act({ action: 'cancel' })}>{t('common.cancel')}</button>
          </p>
        )}
        <div className="backup-table-wrap" data-testid="backup-list">
          {v.backups.length ? (
            <table className="backup-table" aria-label={t('backup.list')}>
              <tbody>
                {v.backups.map((b) => (
                  <tr key={b.name} className="backup-row">
                    <td className="backup-when">{new Date(b.createdAt).toLocaleString(undefined, { hour12: clockStyle.hour12 })}</td>
                    <td className="backup-kind" title={[t(`backup.reason.${b.reason}`), b.appVersion && `v${b.appVersion}`].filter(Boolean).join(' · ')}>
                      {t(b.reason === 'manual' ? 'sp.backup.manual' : 'sp.backup.auto')}
                    </td>
                    <td className="backup-size">{size(b.bytes)}</td>
                    <td className="backup-act">
                      {v.pending !== b.name && (
                        <button className="btn" type="button" disabled={busy} onClick={() => confirm(t('backup.restoreAsk')) && void act({ action: 'restore', name: b.name })}>
                          {t('backup.restore')}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="muted backup-none">{t('backup.none')}</p>}
        </div>
      </div>
    </div>
  )
}
