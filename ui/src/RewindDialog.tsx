// The "Editar a partir daqui" dialog. The engine checks everything before it touches a file; this shows what will happen and
// what stops it. The store puts the message back in the composer (with Desfazer) once the rewind is done.
import { useEffect, useId, useState } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { once } from '../../shared/once.js'
import type { MessageView, RewindPreview, RewindView } from '../../shared/views.js'
import { hhmm } from '../../shared/chat/rows.js'
import { Head, Modal } from './CommitDialog.js'
import { getJson } from './engine.js'
import { useT } from './i18n.js'
import { CheckIcon, FileIcon, RotateCcwIcon, ShieldIcon } from './icons.js'
import { panelDo, panelState } from './panelStore.js'
import { usePrefs } from './prefs.js'
import * as P from '../../shared/panelTabs.js'
import { fork, rewind, undoRewind, useConv, useGitTick, type Conv } from './store.js'

const SHOW = 8
const TEXTS = new Set(['changed_after', 'changed_between', 'other_conversation', 'no_checkpoint', 'big', 'dir_in_way', 'case_rename',
  'outside', 'symlink', 'gitlink', 'busy_folder', 'untrusted', 'interrupted', 'no_backup', 'locked', 'io', 'rollback_failed',
  'changed_after_rewind', 'queue_not_empty', 'rewinding', 'not_first', 'too_late', 'ignored', 'imported', 'folder_changed', 'error'])
const SKIPS = new Set(['no_git', 'git_old', 'home', 'untrusted', 'too_many', 'too_big', 'slow', 'late', 'pending'])
type T = ReturnType<typeof useT>

/** The composer of the conversation on screen gets the focus. After a switch it mounts on the next frames (one per conversation). */
export const focusComposer = (): void => void requestAnimationFrame(() => requestAnimationFrame(() => {
  const go = (tries: number) => {
    if (document.querySelector('dialog[open]')) return
    const el = document.querySelector<HTMLElement>('[data-testid="composer-input"]')
    el?.focus()
    if (tries && (!el || document.activeElement !== el)) setTimeout(() => go(tries - 1), 80)
  }
  go(10)
}))

/** "Bifurcar daqui": the copy opens with its composer ready. Its id, or null when refused (the store says why). */
export async function forkFrom(convId: string, messageId: string): Promise<string | null> {
  const f = await once('fork', () => fork(convId, messageId))
  if (!f?.r?.ok) return null
  // The panel's tabs belong to the conversation: the copy shows the same surface (Mudanças) the original had open.
  if (P.activeKind(panelState(convId)) === 'changes') panelDo(f.convId, (s) => P.open(s, 'changes'))
  focusComposer()
  return f.convId
}

/** One line per reason, naming the file. */
function reason(t: T, code: string, file: string | undefined, o: { conv?: Conv; turnId?: string; agent: string }): string {
  if (code === 'busy') return t('git.why.busy_agent', { agent: o.agent })
  if (!TEXTS.has(code)) return t('rew.why.other', { code })
  return t(`rew.why.${code}` as Key, { file: file || t('rew.aFile'), why: code === 'no_checkpoint' ? skipText(t, o.conv, o.turnId) : '' })
}
/** Why a turn from here on has no restore point: the first one without it says. */
function skipText(t: T, conv: Conv | undefined, turnId: string | undefined): string {
  const from = conv?.turns[turnId ?? '']
  const bad = Object.values(conv?.turns ?? {}).filter((x) => !from || x.startedAt >= from.startedAt).sort((a, b) => a.startedAt - b.startedAt)
    .find((x) => x.cp?.state !== 'ok')
  const k = bad?.cp?.skip ?? (bad?.cp?.state === 'pending' ? 'pending' : 'other')
  return t(`rew.skip.${SKIPS.has(k) ? k : 'other'}` as Key)
}

type Phase = { k: 'idle' } | { k: 'sending' } | { k: 'waiting'; batchId: string } | { k: 'refused' | 'failed'; rw: RewindView }

export function RewindDialog({ convId, m, agent, onClose }: { convId: string; m: MessageView; agent: string; onClose(): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const id = useId()
  const conv = useConv(convId)
  const gitTick = useGitTick(convId)
  const rw = conv?.rewind ?? null
  const [preview, setPreview] = useState<RewindPreview | 'failed' | null>(null)
  const [loading, setLoading] = useState(true)
  const [phase, setPhase] = useState<Phase>({ k: 'idle' })
  const [refusal, setRefusal] = useState<string | null>(null)
  const busy = phase.k === 'sending' || phase.k === 'waiting'
  // Asked again when a restore point lands (checkpoint.changed bumps gitTick) or a turn starts or ends: opened right after a turn, its last one is still saving.
  const cps = `${conv?.turn?.state ?? ''}|${Object.values(conv?.turns ?? {}).map((x) => `${x.id}:${x.cp?.state ?? ''}`).join()}`

  useEffect(() => {
    let live = true
    setLoading(true)
    void getJson<RewindPreview>(`/api/conversations/${encodeURIComponent(convId)}/rewind?messageId=${encodeURIComponent(m.id)}`)
      .then((r) => {
        if (!live) return
        setPreview(r.body ?? 'failed')
        setLoading(false)
      })
    return () => {
      live = false
    }
  }, [convId, m.id, cps, gitTick])

  // rewind.changed says how it went (a files rewind runs after the command; a conversation-only one is done at once).
  useEffect(() => {
    if (phase.k !== 'waiting' || rw?.batchId !== phase.batchId) return
    if (rw.state === 'done') onClose(), focusComposer() // the store refilled the composer and showed Desfazer
    else if (rw.state === 'refused' || rw.state === 'failed') setPhase({ k: rw.state, rw })
  }, [rw, phase])

  const pv = preview && preview !== 'failed' ? preview : null
  const fromTurn = pv?.turnId ? conv?.turns[pv.turnId] : undefined
  const rolledTurns = fromTurn
    ? Object.values(conv?.turns ?? {})
      .filter((x) => x.startedAt >= fromTurn.startedAt)
      .sort((a, b) => a.startedAt - b.startedAt)
    : []
  const why = (code: string, file?: string) => reason(t, code, file, { conv, turnId: pv?.turnId, agent })
  const go = async (files: boolean) => {
    if (busy) return
    setRefusal(null)
    setPhase({ k: 'sending' })
    const { r, batchId } = await rewind(convId, m.id, files)
    if (r?.ok) return setPhase({ k: 'waiting', batchId })
    setPhase({ k: 'idle' })
    setRefusal(r ? why(r.code ?? 'error') : t('rew.why.other', { code: 'offline' }))
  }

  const blockers = pv?.blockers ?? []
  const filesOff = preview === 'failed' ? why('error') : pv && !pv.canFiles ? why(pv.why ?? blockers[0]?.why ?? 'error', blockers[0]?.path) : null
  const filesDisabled = busy || loading || !preview || !!filesOff
  const showFiles = preview === 'failed' || !!pv?.files.length || !!blockers.length
  const end = phase.k === 'refused' || phase.k === 'failed' ? phase.rw : null
  const endLine = end && t(end.state === 'refused' ? 'rew.refused' : 'rew.failed', { why: why(end.error?.code ?? 'error', end.error?.paths?.[0]) })
  const close = () => !busy && onClose()

  return (
    <Modal className="rwd" testid="rewind-dialog" labelledBy={`${id}-t`} describedBy={`${id}-b`} busy={busy} onClose={close}>
      <Head id={`${id}-t`} title={t('rew.title')} onClose={close} />
      <div className="rwd-point">
        <span className="rwd-point-dot" aria-hidden="true"><RotateCcwIcon size={12} /></span>
        <p id={`${id}-b`} className="rwd-body">{t('rew.body')}</p>
      </div>
      {rolledTurns.length > 0 && fromTurn && (
        <div className="rwd-trail" aria-label={t('rew.restorePoint')}>
          <div className="rwd-trail-row rwd-trail-target">
            <span className="rwd-trail-rail" aria-hidden="true"><span className="rwd-trail-dot" /></span>
            <span className="rwd-trail-label">{t('rew.restorePoint')}</span>
            <span className="rwd-trail-time">{hhmm(fromTurn.startedAt, lang)}</span>
            <span className="rwd-trail-badge">{t('rew.rollbackTurns', { n: rolledTurns.length })}</span>
          </div>
          {rolledTurns.slice(0, 4).map((turn) => {
            const fileCount = turn.cp ? turn.cp.files : turn.changedFiles.length
            const added = turn.cp?.added ?? 0
            const removed = turn.cp?.removed ?? 0
            return (
              <div key={turn.id} className="rwd-trail-row rwd-trail-drop">
                <span className="rwd-trail-rail" aria-hidden="true"><span className="rwd-trail-dot" /></span>
                <span className="rwd-trail-time">{hhmm(turn.startedAt, lang)}</span>
                <span className="rwd-trail-meta">
                  {turn.steps > 0 ? t('rew.turnSteps', { n: turn.steps }) : t('tl.files', { n: fileCount })}
                  {turn.steps > 0 && fileCount > 0 && ` · ${t('tl.files', { n: fileCount })}`}
                </span>
                {(added > 0 || removed > 0) && (
                  <span className="rwd-trail-stats">
                    <span className="ap-add">+{added}</span>
                    <span className="ap-del">−{removed}</span>
                  </span>
                )}
                {turn.cp?.state === 'ok' && (
                  <span className="rwd-trail-cp" aria-hidden="true"><CheckIcon size={11} /></span>
                )}
              </div>
            )
          })}
          {rolledTurns.length > 4 && (
            <div className="rwd-trail-row rwd-trail-drop">
              <span className="rwd-trail-rail" aria-hidden="true"><span className="rwd-trail-dot" /></span>
              <span className="rwd-trail-meta">{t('rew.more', { k: rolledTurns.length - 4 })}</span>
            </div>
          )}
        </div>
      )}
      {!preview && <p className="rwd-mute" role="status">{t('rew.loading')}</p>}
      {pv && pv.files.length > 0 && (
        <div className="rwd-files">
          <p className="rwd-files-head">{t('rew.files', { n: pv.files.length })}</p>
          <ul className="rwd-list">
            {pv.files.slice(0, SHOW).map((f) => <li key={f}><FileIcon size={12} /><span>{f}</span></li>)}
            {pv.files.length > SHOW && <li className="rwd-more">{t('rew.more', { k: pv.files.length - SHOW })}</li>}
          </ul>
          {pv.canFiles && <p className="rwd-backup"><ShieldIcon size={12} /><span>{t('rew.backup')}</span></p>}
        </div>
      )}
      {pv && pv.notTracked.length > 0 && (
        <ul className="rwd-lines">
          {pv.notTracked.slice(0, SHOW).map((x) => <li key={x.path}>{t('rew.notTracked', { file: x.path, why: t(`diff.why.${x.why}`) })}</li>)}
          {pv.notTracked.length > SHOW && <li>{t('rew.more', { k: pv.notTracked.length - SHOW })}</li>}
        </ul>
      )}
      {(refusal || endLine) ? (
        <div className="rwd-reason" id={`${id}-why`} data-testid="rewind-reason" role="alert">
          <p>{refusal ?? endLine}</p>
          {end?.error?.paths && end.error.paths.length > 1 && <ul className="rwd-list">{end.error.paths.slice(0, SHOW).map((p) => <li key={p}>{p}</li>)}</ul>}
          {end?.undoable && ( // a roll back that failed half way: Desfazer puts the copy taken before back
            <button type="button" className="btn" data-testid="rewind-undo" onClick={() => void undoRewind(end.batchId).then((r) => r?.ok && close())}>{t('common.undo')}</button>
          )}
        </div>
      ) : filesOff && ( // what stops the files from going back (the conversation alone still can)
        <ul className="rwd-reason rwd-lines rwd-warn" id={`${id}-why`} data-testid="rewind-reason">
          {blockers.length ? blockers.slice(0, SHOW).map((b, i) => <li key={`${b.why}:${b.path}:${i}`}>{why(b.why, b.path)}</li>) : <li>{filesOff}</li>}
          {blockers.length > SHOW && <li>{t('rew.more', { k: blockers.length - SHOW })}</li>}
        </ul>
      )}
      {busy && <p className="rwd-mute" role="status">{t('rew.running')}</p>}
      <div className="rwd-actions">
        <button type="button" className="btn git-text-btn" disabled={busy} onClick={close}>{t('common.cancel')}</button>
        <button type="button" className="btn" data-testid="rewind-convo" disabled={busy} onClick={() => void go(false)}>{t('rew.convo')}</button>
        {showFiles && (
          <button type="button" className="btn rwd-danger" data-testid="rewind-files" disabled={busy} aria-disabled={filesDisabled || undefined}
            aria-describedby={filesOff ? `${id}-why` : undefined} title={filesOff ?? undefined} onClick={() => !filesDisabled && void go(true)}>
            {t('rew.both')}
          </button>
        )}
      </div>
    </Modal>
  )
}
