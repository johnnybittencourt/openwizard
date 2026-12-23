// "Fazer commit no ramo {b}": the uncommitted files (the ones this conversation changed come checked), the editable
// commit text (a model writes it only on "Escrever com IA") and Fazer commit. Also the push-to-default confirmation. Native <dialog>: focus
// stays inside, Esc closes, width min(480px, 100vw - 32px).
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { commitMessage } from '../../shared/chat/gitaction.js'
import type { GitView } from '../../shared/views.js'
import { enc, getJson, postJson } from './engine.js'
import { errText, Nums, Status } from './GitChip.js'
import { useT } from './i18n.js'
import { CopyIcon, GitBranchIcon, XIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { copyText, toast } from './store.js'

type Change = { path: string; oldPath?: string; status: 'A' | 'M' | 'D' | 'R'; added: number | null; removed: number | null; mine: boolean }

/** The app's modal window (blurred backdrop, radius 30, padding 24): showModal on mount, Esc and a click outside the
 *  box close it (a click on its own padding does not, the backdrop belongs to the element too). */
export function Modal({ testid, labelledBy, describedBy, busy, className, onClose, children }: { testid: string; labelledBy: string
  describedBy?: string; busy?: boolean; className?: string; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const d = ref.current!
    if (!d.open) d.showModal()
    return () => d.close()
  }, [])
  const outside = (e: React.MouseEvent<HTMLDialogElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  return (
    <dialog ref={ref} className={className ? `git-dialog ${className}` : 'git-dialog'} data-testid={testid} aria-labelledby={labelledBy}
      aria-describedby={describedBy} aria-busy={busy || undefined} onCancel={(e) => (e.preventDefault(), onClose())} onClick={(e) => e.target === e.currentTarget && outside(e) && onClose()}>
      {children}
    </dialog>
  )
}

/** Title + X: the head every dialog of the app has. */
export function Head({ id, title, onClose, children }: { id: string; title: string; onClose(): void; children?: ReactNode }) {
  const t = useT()
  return (
    <header className="git-dialog-head">
      <h2 id={id} className="git-dialog-title">{title}</h2>
      {children}
      <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}><XIcon size={16} /></button>
    </header>
  )
}

export function CommitDialog({ convId, git, onClose, onDone }: { convId: string; git: GitView; onClose(): void; onDone?(sha: string): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const id = useId()
  const all = useRef<HTMLInputElement>(null)
  const msgRef = useRef<HTMLTextAreaElement>(null)
  const [changes, setChanges] = useState<Change[] | null | 'failed'>(null)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [message, setMessage] = useState<string | null>(null) // null = follow the automatic text
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<{ text: string; command?: string; copy: string } | null>(null)
  useEffect(() => {
    msgRef.current?.focus()
  }, [])
  useEffect(() => {
    let live = true
    void getJson<{ changes?: Change[] }>(`/api/conversations/${enc(convId)}/git?files=1`).then((r) => {
      if (!live) return
      if (!r.body?.changes) return setChanges('failed')
      setChanges(r.body.changes)
      setPicked(new Set(r.body.changes.filter((c) => c.mine).map((c) => c.path)))
    })
    return () => {
      live = false
    }
  }, [convId])
  const list = Array.isArray(changes) ? changes : []
  const chosen = list.filter((c) => picked.has(c.path))
  const text = message ?? commitMessage(chosen, lang)
  useEffect(() => {
    if (all.current) all.current.indeterminate = chosen.length > 0 && chosen.length < list.length
  })
  const why = !chosen.length ? t('commit.pickOne') : !text.trim() ? t('commit.needMessage') : ''
  const toggle = (p: string) => setPicked((s) => {
    const n = new Set(s)
    if (!n.delete(p)) n.add(p)
    return n
  })
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (why || busy) return
    setBusy(true)
    setErr(null)
    // A rename commits both of its sides.
    const r = await postJson<{ sha: string }>(`/api/conversations/${enc(convId)}/git/commit`,
      { paths: chosen.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])), message: text.trim() })
    setBusy(false)
    if (r.body) {
      toast({ text: t('commit.done', { sha: r.body.sha.slice(0, 7) }) })
      return onDone ? onDone(r.body.sha) : onClose()
    }
    const command = t('commit.identityCmd')
    setErr(r.code === 'no_identity' ? { text: t('commit.err.no_identity'), command, copy: command }
      : { text: errText(t, 'commit', r.code, r.text), copy: [r.code, r.text].filter(Boolean).join(': ') || 'offline' })
  }
  const copy = (s: string) => copyText(s)
  // "Escrever com IA": the model writes the message from the chosen files, in the style the Settings choose.
  const [writing, setWriting] = useState(false)
  async function write() {
    setWriting(true)
    setErr(null)
    const r = await postJson<{ text: string }>(`/api/conversations/${enc(convId)}/git/write`, { kind: 'commit', paths: chosen.flatMap((c) => (c.oldPath ? [c.path, c.oldPath] : [c.path])) })
    setWriting(false)
    if (r.body) setMessage(r.body.text)
    else setErr({ text: errText(t, 'commit', r.code, r.text), copy: [r.code, r.text].filter(Boolean).join(': ') || 'offline' })
  }
  const branchName = git.branch ?? t('git.detached')
  return (
    <Modal testid="commit-dialog" labelledBy={`${id}-h`} onClose={onClose}>
      <form className="git-dialog-box" onSubmit={submit}>
        <div className="git-dialog-top">
          <Head id={`${id}-h`} title={t('commit.submit')} onClose={onClose} />
          <div className="git-branch-row">
            <span className="git-branch-sub" title={branchName}>
              <GitBranchIcon size={12} />
              <span>{branchName}</span>
            </span>
            {git.onDefault && <span className="git-badge">{t('commit.default')}</span>}
          </div>
        </div>
        {changes === null && <p className="git-muted">{t('common.loading')}</p>}
        {changes === 'failed' && <p className="git-err" role="alert">{t('git.failed')}</p>}
        {Array.isArray(changes) && !list.length && <p className="git-muted">{t('commit.empty')}</p>}
        {list.length > 0 && (
          <fieldset className="git-files">
            <legend className="git-sr">{t('commit.files')}</legend>
            <label className="git-file git-file-all">
              <input ref={all} type="checkbox" className="check-input" checked={chosen.length === list.length}
                onChange={() => setPicked(chosen.length === list.length ? new Set() : new Set(list.map((c) => c.path)))} />
              <span>{t('commit.all')}</span>
              <span className="git-muted">{chosen.length}/{list.length}</span>
            </label>
            <div className="git-file-list">
              {list.map((c) => (
                <label key={c.path} className="git-file" data-testid="commit-file">
                  <input type="checkbox" className="check-input" checked={picked.has(c.path)} onChange={() => toggle(c.path)} />
                  <Status s={c.status} />
                  <span className="git-file-path" title={c.oldPath ? `${c.oldPath} → ${c.path}` : c.path}>{c.path}</span>
                  <Nums added={c.added} removed={c.removed} />
                </label>
              ))}
            </div>
            <p className="git-note">{t('commit.note')}</p>
          </fieldset>
        )}
        <label className="git-field">
          <span className="label">{t('commit.message')}
            <button type="button" className="link-btn" data-testid="commit-write" disabled={writing || busy || !chosen.length} onClick={() => void write()}>{t(writing ? 'commit.writing' : 'commit.write')}</button>
          </span>
          <textarea ref={msgRef} autoFocus rows={3} value={text} maxLength={10_000} onChange={(e) => setMessage(e.target.value)} />
        </label>
        {err && (
          <div className="git-err" role="alert">
            <p>{err.text}</p>
            {err.command && <code className="git-cmd">{err.command}</code>}
            <button type="button" className="link-btn" onClick={() => copy(err.copy)}><CopyIcon size={14} /> {t('toast.copyError')}</button>
          </div>
        )}
        <footer className="git-dialog-foot">
          <button type="button" className="btn ghost" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="commit-submit" aria-disabled={!!why || busy || undefined} title={why || undefined}
            aria-busy={busy || undefined}>
            {busy && <span className="git-spin" aria-hidden="true" />}{t(busy ? 'git.committing' : 'commit.submit')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}

/** "Enviar direto para {main}?": a push to the default branch changes it for everyone, so it asks first. */
export function PushDialog({ branch, onCancel, onConfirm }: { branch: string; onCancel(): void; onConfirm(): void }) {
  const t = useT()
  const id = useId()
  return (
    <Modal testid="push-dialog" labelledBy={`${id}-h`} onClose={onCancel}>
      <div className="git-dialog-box">
        <Head id={`${id}-h`} title={t('push.confirmTitle', { branch })} onClose={onCancel} />
        <p className="git-dialog-text">{t('push.confirmText')}</p>
        <footer className="git-dialog-foot">
          <button type="button" className="btn ghost" autoFocus onClick={onCancel}>{t('common.cancel')}</button>
          <button type="button" className="btn primary" data-testid="push-confirm" onClick={onConfirm}>{t('push.confirm')}</button>
        </footer>
      </div>
    </Modal>
  )
}
