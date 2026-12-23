// "Criar skill a partir desta conversa": drafts a SKILL.md via the conversation's own agent,
// lets the user edit it, pick Projeto or Pessoal, and saves it locally.
import { useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import type { Key } from '../../shared/i18n/index.js'
import { ptBR } from '../../shared/i18n/pt-BR.js'
import { cleanSkillReply, type SkillFolders, type SkillWhere } from '../../shared/skills.js'
import { enc, postJson } from './engine.js'
import { useT } from './i18n.js'
import { showPath } from './status.js'
import { toast, useConv } from './store.js'
import './skill-dialog.css'

type DraftResponse = {
  messageId?: string
  content?: string
  folders: SkillFolders
}

type SaveResponse = {
  path: string
  name: string
}

function routeError(t: (key: Key) => string, code: string | null): string {
  if (!code) return t('error.fallback')
  if (`error.${code}` in ptBR) return t(`error.${code}` as Key)
  return code
}

export function SkillDialog({ convId, onClose }: { convId: string; onClose(): void }) {
  const t = useT()
  const conv = useConv(convId)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const whereName = useId()
  const started = useRef(false)
  const alive = useRef(true)

  const [step, setStep] = useState<'draft' | 'edit'>('draft')
  const [busy, setBusy] = useState<'drafting' | 'saving' | null>('drafting')
  const [waitMsgId, setWaitMsgId] = useState<string | null>(null)
  const [content, setContent] = useState('')
  const [folders, setFolders] = useState<SkillFolders | null>(null)
  const [where, setWhere] = useState<SkillWhere>('personal')
  const [error, setError] = useState<string | null>(null)
  const [exists, setExists] = useState(false)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    const d = dialogRef.current
    if (!d) return
    if (!d.open) d.showModal()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const startDraft = async () => {
    setStep('draft')
    setBusy('drafting')
    setError(null)
    setExists(false)
    setWaitMsgId(null)
    const r = await postJson<DraftResponse>(`/api/conversations/${enc(convId)}/skill/draft`, {})
    if (!alive.current) return
    if (!r.body) {
      setBusy(null)
      setError(routeError(t, r.code))
      return
    }
    setFolders(r.body.folders)
    setWhere(r.body.folders.project ? 'project' : 'personal')
    if (typeof r.body.content === 'string') {
      setContent(cleanSkillReply(r.body.content))
      setStep('edit')
      setBusy(null)
      return
    }
    if (r.body.messageId) {
      setWaitMsgId(r.body.messageId)
      return
    }
    setBusy(null)
    setError(t('skill.draftFailed'))
  }

  useEffect(() => {
    if (started.current) return
    started.current = true
    void startDraft()
  }, [])

  // Pick up the agent's reply to the drafting message from the live conversation store.
  useEffect(() => {
    if (!waitMsgId || !conv) return
    const q = conv.queue.find((x) => x.messageId === waitMsgId)
    if (q && (q.state === 'failed' || q.state === 'interrupted')) {
      setWaitMsgId(null)
      setBusy(null)
      setError(t('skill.draftFailed'))
      return
    }
    const mine = conv.messages.find((m) => m.id === waitMsgId)
    if (!mine) return
    const reply = mine.deliveredIn
      ? conv.messages.find((m) => m.author === 'agent' && m.kind === 'text' && m.turnId === mine.deliveredIn)
      : conv.messages.find((m) => m.author === 'agent' && m.kind === 'text' && m.n > mine.n)
    if (reply) {
      if (reply.status === 'done') {
        setContent(cleanSkillReply(reply.text))
        setWaitMsgId(null)
        setBusy(null)
        setStep('edit')
      } else if (reply.status === 'failed' || reply.status === 'interrupted') {
        setWaitMsgId(null)
        setBusy(null)
        setError(t('skill.draftFailed'))
      }
      return
    }
    if (mine.deliveredIn) {
      const turn = conv.turns[mine.deliveredIn]
      if (turn && (turn.state === 'failed' || turn.state === 'interrupted')) {
        setWaitMsgId(null)
        setBusy(null)
        setError(t('skill.draftFailed'))
      }
    }
  }, [waitMsgId, conv?.messages, conv?.queue, conv?.turns, t])

  const onDialogClick = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy === 'saving' || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) {
      onClose()
    }
  }

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (busy !== null || !content.trim()) return
    setBusy('saving')
    setError(null)
    const r = await postJson<SaveResponse>(`/api/conversations/${enc(convId)}/skill/save`, {
      content,
      where,
      ...(exists ? { overwrite: true } : {}),
    })
    if (!alive.current) return
    setBusy(null)
    if (!r.body) {
      if (r.status === 409) {
        setExists(true)
        setError(`${routeError(t, r.code)} ${t('skill.overwriteHint')}`)
      } else {
        setExists(false)
        setError(routeError(t, r.code))
      }
      return
    }
    toast({
      key: 'skill.saved',
      vars: { name: r.body.name, path: showPath(r.body.path) },
    })
    onClose()
  }

  const working = busy !== null
  const noProject = folders?.project === null

  return (
    <dialog
      ref={dialogRef}
      className="skill-dialog"
      data-testid="skill-dialog"
      aria-labelledby={titleId}
      aria-busy={working || undefined}
      onCancel={(e) => {
        if (busy === 'saving') e.preventDefault()
        else onClose()
      }}
      onClick={onDialogClick}
    >
      <form className="skill-dialog-form" onSubmit={(e) => void save(e)}>
        <header className="skill-dialog-head">
          <h2 id={titleId} className="skill-dialog-title">{t('skill.title')}</h2>
          <p className="skill-dialog-desc">{t('skill.desc')}</p>
        </header>

        <div className="skill-dialog-body">
          {step === 'draft' && busy === 'drafting' && (
            <div className="skill-drafting" role="status">
              <span className="skill-spinner" aria-hidden="true" />
              <span>{t('skill.drafting')}</span>
            </div>
          )}

          {step === 'edit' && (
            <>
              <textarea
                className="skill-editor"
                aria-label="SKILL.md"
                rows={16}
                spellCheck={false}
                value={content}
                disabled={working}
                onChange={(e) => {
                  setContent(e.target.value)
                  setExists(false)
                  setError(null)
                }}
              />

              <fieldset className="skill-where">
                <legend className="skill-where-legend">{t('skill.where')}</legend>
                <label className="skill-opt" data-disabled={noProject || undefined}>
                  <input
                    type="radio"
                    name={whereName}
                    value="project"
                    checked={where === 'project'}
                    disabled={working || noProject}
                    onChange={() => {
                      setWhere('project')
                      setExists(false)
                      setError(null)
                    }}
                  />
                  <span className="skill-opt-text">
                    <span className="skill-opt-label">{t('skill.whereProject')}</span>
                    <span className="skill-opt-path muted">
                      {folders?.project ? showPath(folders.project) : t('skill.noProject')}
                    </span>
                  </span>
                </label>

                <label className="skill-opt">
                  <input
                    type="radio"
                    name={whereName}
                    value="personal"
                    checked={where === 'personal'}
                    disabled={working}
                    onChange={() => {
                      setWhere('personal')
                      setExists(false)
                      setError(null)
                    }}
                  />
                  <span className="skill-opt-text">
                    <span className="skill-opt-label">{t('skill.wherePersonal')}</span>
                    <span className="skill-opt-path muted">
                      {folders ? showPath(folders.personal) : ''}
                    </span>
                  </span>
                </label>
              </fieldset>
            </>
          )}

          {error && <p className="skill-error" role="alert">{error}</p>}
        </div>

        <footer className="skill-dialog-foot">
          <button
            className="btn"
            type="button"
            disabled={busy === 'saving'}
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>

          {step === 'edit' ? (
            <button
              className="btn primary"
              type="submit"
              data-testid="skill-save"
              disabled={working || !content.trim()}
            >
              {busy === 'saving' ? t('skill.saving') : exists ? t('skill.replace') : t('common.save')}
            </button>
          ) : busy === null ? (
            <button
              className="btn primary"
              type="button"
              onClick={() => void startDraft()}
            >
              {t('common.retry')}
            </button>
          ) : null}
        </footer>
      </form>
    </dialog>
  )
}
