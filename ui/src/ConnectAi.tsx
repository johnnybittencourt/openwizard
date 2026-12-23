// The card under the new-chat box while no AI is ready: Claude and ChatGPT, one button each that installs and signs in in place.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { ProviderStatus, StateView } from '../../shared/views.js'
import { InstallCommand, InstallDocs, signIn } from './Accounts.js'
import { postJson } from './engine.js'
import { useT } from './i18n.js'
import { ProviderMark } from './icons.js'
import { errorKey } from './status.js'
import './connect-ai.css'

const NAMES = { claude: 'Claude', codex: 'ChatGPT' } as const
type Id = keyof typeof NAMES
const INSTALL_ERRORS = ['blocked', 'timeout', 'not_found', 'failed', 'not_here', 'busy', 'unavailable'] as const

export function ConnectAi({ s }: { s: StateView }) {
  const t = useT()
  const rows = (['claude', 'codex'] as const).flatMap((id) => s.providers.find((p) => p.id === id) ?? []).sort((a, b) => Number(b.found) - Number(a.found))
  const installing = rows.some((p) => p.setup?.status === 'running')
  const looking = useRef(false)
  useEffect(() => {
    if (installing) return
    const look = () => {
      if (looking.current) return
      looking.current = true
      void postJson('/api/providers/refresh').finally(() => (looking.current = false))
    }
    addEventListener('focus', look)
    return () => removeEventListener('focus', look)
  }, [installing])
  if (rows.some((p) => p.checking)) return <p className="cai cai-checking" data-testid="connect-ai" tabIndex={-1} role="status">{t('cmp.ai.checking')}</p>
  return (
    <section className="cai" data-testid="connect-ai" tabIndex={-1} aria-labelledby="cai-title">
      <h3 id="cai-title" className="cai-title">{t('cmp.ai.title')}</h3>
      {rows.map((p, i) => <Row key={p.id} p={p} id={p.id as Id} s={s} first={i === 0} blocked={installing && p.setup?.status !== 'running'} />)}
      <a className="cai-others" href="#/configuracoes/provedores">{t('cmp.ai.others')}</a>
    </section>
  )
}

function Row({ p, id, s, first, blocked }: { p: ProviderStatus; id: Id; s: StateView; first: boolean; blocked: boolean }) {
  const t = useT()
  const [pending, setPending] = useState(false)
  const [err, setErr] = useState<{ code: string; found: boolean } | null>(null)
  const [code, setCode] = useState('')
  const signing = s.defaultSignIn?.[id]
  const installing = p.setup?.status === 'running'
  const run = async (cancel?: true) => {
    setPending(true)
    const body = { provider: id, ...(cancel && { cancel }) }
    const r = await postJson<{ ok?: boolean; code?: string }>(p.found ? '/api/signin' : '/api/providers/install', body)
    setPending(false)
    setErr(r.body?.ok ? null : { code: r.body?.code ?? r.code ?? 'offline', found: p.found })
  }
  const sendCode = async (ev: FormEvent) => {
    ev.preventDefault()
    const r = await signIn(id, null, { code }).catch(() => null)
    if (r?.ok) setCode('')
    else setErr({ code: 'offline', found: p.found })
  }
  const own = err?.found === p.found ? err.code : null // an install error ends once the program is there
  const failed = own ?? (p.setup?.status === 'failed' ? p.setup.code ?? 'failed' : null)
  const known = INSTALL_ERRORS.find((x) => x === failed)
  const busy = installing || !!signing
  return (
    <div className="cai-row" data-testid={`connect-${id}`}>
      <div className="cai-main">
        <span className="cai-mark"><ProviderMark provider={id} size={16} /></span>
        <div className="row-text">
          <div className="row-title">{NAMES[id]}</div>
          <div className="row-desc" role="status">{t(installing ? 'cmp.ai.installingDesc' : signing ? 'cmp.ai.waitingDesc' : 'cmp.ai.plan', { name: NAMES[id] })}</div>
        </div>
        {busy && <button type="button" className="link-btn" disabled={pending} onClick={() => void run(true)}>{t('common.cancel')}</button>}
        <button type="button" className={first && !busy ? 'btn primary' : 'btn'} data-testid={`connect-${id}-go`} disabled={busy || pending || blocked} onClick={() => void run()}>
          {t(installing ? 'cmp.ai.installing' : signing ? 'cmp.ai.waiting' : p.found ? 'providers.acct.signIn' : failed ? 'common.retry' : 'cmp.ai.install')}
        </button>
      </div>
      {signing?.userCode && (
        <p className="prov-code-line">{t('providers.acct.enterCode')} <code className="m365-code">{signing.userCode}</code> {t('providers.acct.inBrowser')}</p>
      )}
      {signing?.url && (
        <details className="cai-more" open={!!signing.userCode}>
          <summary>{t('cmp.ai.trouble')}</summary>
          <a className="btn" href={signing.url} target="_blank" rel="noreferrer noopener">{t('providers.acct.openBrowser')}</a>
          {!signing.userCode && (
            <form className="prov-callback" onSubmit={sendCode}>
              <label>
                {t('acc.codePh')}
                <input className="set-text" value={code} autoComplete="off" maxLength={16_384} onChange={(ev) => setCode(ev.target.value)} />
              </label>
              <button className="btn" type="submit" disabled={!code.trim()}>{t('providers.acct.continue')}</button>
            </form>
          )}
        </details>
      )}
      {failed && !busy && (
        <div className="cai-fail">
          <p className="pop-error" role="alert">{known ? t(`cmp.ai.err.${known}`) : t(errorKey(failed))}</p>
          {!own && p.setup?.message && <code className="cai-reason">{p.setup.message}</code>}
          {!p.found && <>
            <p className="row-desc">{t('cmp.ai.needsNode')}</p>
            <div className="cai-help"><InstallCommand provider={id} /><InstallDocs provider={id} /></div>
          </>}
        </div>
      )}
    </div>
  )
}
