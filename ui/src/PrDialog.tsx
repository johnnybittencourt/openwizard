// "Criar pull request / merge request": title and description (a cheap model writes them only on "Escrever com IA"),
// the base branch, draft, then the connected account (gh or glab) creates it and the link stays on screen.
import { useEffect, useId, useState, type FormEvent } from 'react'
import { Head, Modal } from './CommitDialog.js'
import { enc, postJson } from './engine.js'
import { errText, external } from './GitChip.js'
import { useT } from './i18n.js'
import { CopyIcon, GitBranchIcon } from './icons.js'
import { SelectMenu } from './SelectMenu.js'
import { copyText, toast } from './store.js'

type Draft = { service: 'github' | 'gitlab' | null; branch: string; base: string | null; bases: string[]; title: string; body: string }

export function PrDialog({ convId, onClose, onDone }: { convId: string; onClose(): void; onDone(): void }) {
  const t = useT()
  const id = useId()
  const [d, setD] = useState<Draft | null | 'failed'>(null)
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [base, setBase] = useState('')
  const [draft, setDraft] = useState(false)
  const [busy, setBusy] = useState<'write' | 'create' | null>(null)
  const [err, setErr] = useState<{ text: string; copy: string } | null>(null)
  const [made, setMade] = useState<{ url: string; number: number; existed: boolean } | null>(null)
  const url = `/api/conversations/${enc(convId)}/git`
  useEffect(() => {
    let live = true
    void postJson<Draft>(`${url}/pr-draft`, {}).then((r) => {
      if (!live) return
      setD(r.body ?? 'failed')
      if (r.body) setBase(r.body.base ?? '')
    })
    return () => {
      live = false
    }
  }, [url])
  const fail = (r: { code: string | null; text?: string }) => setErr({ text: errText(t, 'pr', r.code, r.text), copy: [r.code, r.text].filter(Boolean).join(': ') || 'offline' })
  async function write() {
    setBusy('write')
    setErr(null)
    const r = await postJson<Draft>(`${url}/pr-draft`, { ai: true })
    setBusy(null)
    if (!r.body) return fail(r)
    setTitle(r.body.title)
    setBody(r.body.body)
  }
  const ready: Draft | null = d && d !== 'failed' && d.service ? d : null
  const why = !ready ? t('pr.form.noService') : !title.trim() ? t('pr.form.needTitle') : ''
  async function submit(e: FormEvent) {
    e.preventDefault()
    if (why || busy) return
    setBusy('create')
    setErr(null)
    const r = await postJson<{ url: string; number: number; existed: boolean }>(`${url}/pr`, { title: title.trim(), body, base: base || null, draft })
    setBusy(null)
    if (!r.body) return fail(r)
    setMade(r.body)
    toast({ text: t(r.body.existed ? 'pr.exists' : 'pr.done', { n: r.body.number }) })
    onDone()
  }
  const gitlab = ready?.service === 'gitlab'
  const head = t(gitlab ? 'pr.form.titleMr' : 'pr.form.titlePr')
  return (
    <Modal testid="pr-dialog" labelledBy={`${id}-h`} busy={!!busy} onClose={onClose}>
      <form className="git-dialog-box" onSubmit={submit}>
        <div className="git-dialog-top">
          <Head id={`${id}-h`} title={head} onClose={onClose} />
          {ready && (
            <div className="git-branch-row">
              <span className="git-branch-sub" title={ready.branch}><GitBranchIcon size={12} /><span>{ready.branch}</span></span>
              <span className="git-muted">{t(gitlab ? 'pr.form.viaGitlab' : 'pr.form.viaGithub')}</span>
            </div>
          )}
        </div>
        {d === null && <p className="git-muted">{t('common.loading')}</p>}
        {(d === 'failed' || (d && !d.service)) && <p className="git-err" role="alert">{t('pr.form.noService')}</p>}
        {made ? (
          <div className="git-pr-made" data-testid="pr-made">
            <p className="git-dialog-text">{t(made.existed ? 'pr.exists' : 'pr.done', { n: made.number })}</p>
            <code className="git-cmd" data-testid="pr-made-url">{made.url}</code>
            <footer className="git-dialog-foot">
              <button type="button" className="btn ghost" onClick={() => copyText(made.url)}><CopyIcon size={14} /> {t('pr.form.copyLink')}</button>
              <button type="button" className="btn primary" data-testid="pr-made-open" onClick={() => (external(made.url), onClose())}>{t('pr.form.open')}</button>
            </footer>
          </div>
        ) : ready && (
          <>
            <label className="git-field">
              <span className="label">{t('pr.form.title')}
                <button type="button" className="link-btn" data-testid="pr-write" disabled={!!busy} onClick={() => void write()}>{t(busy === 'write' ? 'commit.writing' : 'commit.write')}</button>
              </span>
              <input className="conn-input" data-testid="pr-title" autoFocus value={title} maxLength={256} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="git-field">
              <span className="label">{t('pr.form.body')}</span>
              <textarea rows={6} data-testid="pr-body" value={body} maxLength={65_536} onChange={(e) => setBody(e.target.value)} />
            </label>
            <div className="git-field git-field-row">
              <span className="label">{t('pr.form.base')}</span>
              <SelectMenu testid="pr-base" label={t('pr.form.base')} value={base} width={240}
                options={(ready.bases.length ? ready.bases : [base]).map((b) => ({ value: b, label: b || t('pr.form.baseDefault') }))} onChange={setBase} />
            </div>
            <div className="git-field git-field-row">
              <span className="label">{t('pr.form.draft')}</span>
              <button type="button" className="switch" role="switch" data-testid="pr-draft" aria-checked={draft} aria-label={t('pr.form.draft')} onClick={() => setDraft(!draft)} />
            </div>
          </>
        )}
        {err && (
          <div className="git-err" role="alert">
            <p>{err.text}</p>
            <button type="button" className="link-btn" onClick={() => copyText(err.copy)}><CopyIcon size={14} /> {t('toast.copyError')}</button>
          </div>
        )}
        {!made && (
          <footer className="git-dialog-foot">
            <button type="button" className="btn ghost" onClick={onClose}>{t('common.cancel')}</button>
            <button type="submit" className="btn primary" data-testid="pr-submit" aria-disabled={!!why || !!busy || undefined} title={why || undefined} aria-busy={busy === 'create' || undefined}>
              {busy === 'create' && <span className="git-spin" aria-hidden="true" />}{t(busy === 'create' ? 'git.opening' : 'pr.form.submit')}
            </button>
          </footer>
        )}
      </form>
    </Modal>
  )
}
