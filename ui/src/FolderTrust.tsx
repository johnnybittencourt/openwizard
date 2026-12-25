// "Confiar nesta pasta": the one question about a project folder whose own settings for an AI would run something by themselves
// (engine/trust.ts). It never blocks the message: until the answer, the AI works without those settings.
import { useEffect, useState } from 'react'
import type { FolderTrust, ProviderId } from '../../shared/views.js'
import { getJson, postJson } from './engine.js'
import { useT } from './i18n.js'
import { ShieldIcon } from './icons.js'
import { PROVIDER_NAMES } from './status.js'
import { toast } from './store.js'

const REVIEW = 'ow:folder-trust'
const ANSWERED = 'ow:folder-trust-answered' // the card and the details row each hold a copy

function useFolderTrust(convId: string | null, projectId: string | null, busy: boolean, provider?: ProviderId) {
  const [trust, setTrust] = useState<FolderTrust | null>(null)
  useEffect(() => {
    const ac = new AbortController()
    const load = () => void ((convId || projectId) && getJson<FolderTrust>(`/api/folder-trust?${new URLSearchParams(convId ? { conversation: convId } : { project: projectId!, provider: provider ?? '' })}`, ac.signal)
      .then((r) => ac.signal.aborted || setTrust(r.body)))
    load()
    addEventListener('focus', load)
    addEventListener(REVIEW, load)
    addEventListener(ANSWERED, load)
    return () => (ac.abort(), removeEventListener('focus', load), removeEventListener(REVIEW, load), removeEventListener(ANSWERED, load))
  }, [convId, projectId, busy, provider])
  return [trust, setTrust] as const
}

export function FolderTrustCard({ convId, projectId, provider, busy }: { convId: string | null; projectId: string | null; provider: ProviderId; busy: boolean }) {
  const t = useT()
  const [trust, setTrust] = useFolderTrust(convId, projectId, busy, provider)
  const ai = PROVIDER_NAMES[provider]
  const [review, setReview] = useState(false)
  const [sending, setSending] = useState(false)
  useEffect(() => {
    const open = () => setReview(true)
    addEventListener(REVIEW, open)
    return () => removeEventListener(REVIEW, open)
  }, [])
  if (!trust || !trust.items.length || (trust.state !== 'ask' && !review)) return null
  const answer = async (yes: boolean) => {
    setSending(true)
    const r = await postJson<FolderTrust>('/api/folder-trust', { ...(convId ? { conversation: convId } : { project: projectId, provider }), trust: yes, items: trust.items.map((x) => x.id) })
    setSending(false)
    if (!r.body) return toast({ code: r.code ?? 'offline', error: r.code ?? 'offline' })
    setReview(false)
    setTrust(r.body)
    dispatchEvent(new Event(ANSWERED))
  }
  return (
    <section className="trust" data-testid="folder-trust" aria-label={t('trust.title')}>
      <strong className="trust-title"><ShieldIcon size={14} />{t('trust.title')}</strong>
      <code className="trust-folder" title={trust.folder}>{trust.folder}</code>
      <p>{t('trust.body', { ai })}</p>
      <ul className="trust-list" tabIndex={0}>
        {trust.items.map((x) => <li key={x.id}><span>{t(`trust.kind.${x.kind}`)}</span><code>{x.text}</code></li>)}
      </ul>
      <p>{provider === 'gemini' ? t('trust.without.gemini') : t('trust.without', { ai, file: provider === 'claude' ? 'CLAUDE.md' : 'AGENTS.md' })}</p>
      <div className="trust-actions">
        <button type="button" className="cb-act" data-testid="trust-no" disabled={sending} onClick={() => void answer(false)}>{t('trust.no')}</button>
        <button type="button" className="cb-act" data-testid="trust-yes" disabled={sending} onClick={() => void answer(true)}>{t('trust.yes')}</button>
      </div>
    </section>
  )
}

/** In the chat's details: the way back after either answer. */
export function FolderTrustRow({ convId, close }: { convId: string; close?(): void }) {
  const t = useT()
  const [trust] = useFolderTrust(convId, null, false)
  if (!trust?.items.length || trust.state === 'ask') return null
  return (
    <button type="button" className="td-row td-open" data-testid="td-folder-trust" onClick={() => (close?.(), dispatchEvent(new Event(REVIEW)))}>
      <ShieldIcon size={14} /><span className="td-text">{t(trust.state === 'ok' ? 'trust.on' : 'trust.off')}</span>
    </button>
  )
}
