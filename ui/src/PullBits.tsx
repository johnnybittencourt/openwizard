// Small pieces the pull request list, detail and code tab share: state and checks marks, people, labels, refusal texts, two-click confirm.
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { labelColor, type Actor, type ChecksSummary, type PullLabel, type PullReview, type PullState, type Service } from '../../shared/pulls.js'
import type { Key, Vars } from '../../shared/i18n/index.js'
import { ptBR } from '../../shared/i18n/pt-BR.js'
import { Avatar } from './Avatar.js'
import { useT } from './i18n.js'
import { AlertIcon, CheckIcon, PullRequestIcon, XIcon } from './icons.js'
import { usePrefs } from './prefs.js'
import { ago } from './Sidebar.js'

export const openExternal = (url: string): void => void (/^https:\/\//.test(url) && window.open(url, '_blank', 'noopener,noreferrer'))

const CODES = ['gh_missing', 'gh_login', 'glab_missing', 'glab_login', 'not_found', 'forbidden', 'rate_limited', 'too_large', 'changed', 'offline', 'no_checkout', 'no_writer', 'no_head', 'bad_request'] as const
/** The text for a refusal code of /api/pulls/*; anything else says "other". */
export const errKey = (code: string | null | undefined): Key => ((CODES as readonly string[]).includes(code ?? '') ? `pull.err.${code}` : 'pull.err.other') as Key

/** The service a pull request screen is about: its texts say "merge request" for GitLab (a key's `.mr` variant) and "pull request" for GitHub. */
const ServiceContext = createContext<Service>('github')
export const ServiceProvider = ServiceContext.Provider
/** `t` for a service: a GitLab screen reads `key.mr` where the catalog has one, the plain key otherwise. */
export const textFor = (t: (key: Key, vars?: Vars) => string, service: Service) => (key: Key, vars?: Vars): string =>
  t(service === 'gitlab' && `${key}.mr` in ptBR ? (`${key}.mr` as Key) : key, vars)
export function usePullT(): (key: Key, vars?: Vars) => string {
  const service = useContext(ServiceContext)
  const t = useT()
  return useCallback((key: Key, vars?: Vars) => textFor(t, service)(key, vars), [t, service])
}
export function StateGlyph({ state, draft }: { state: PullState; draft: boolean }) {
  const t = useT()
  const s = draft && state === 'open' ? 'draft' : state
  return (
    <span className="pull-glyph" data-state={s} role="img" aria-label={t(`pull.state.${s}` as Key)} title={t(`pull.state.${s}` as Key)}>
      <PullRequestIcon size={15} />
    </span>
  )
}

export function ChecksMark({ state }: { state: ChecksSummary | undefined }) {
  const t = useT()
  if (!state || state === 'none') return null
  return (
    <span className="pull-checks" data-state={state} role="img" aria-label={t(`pull.checks.${state}` as Key)} title={t(`pull.checks.${state}` as Key)}>
      {state === 'passing' ? <CheckIcon size={12} /> : state === 'failing' ? <XIcon size={12} /> : <span className="pull-checks-dot" />}
    </span>
  )
}

export function ReviewMark({ review }: { review: PullReview | null | undefined }) {
  const t = useT()
  if (!review) return null
  return <span className="pull-review" data-review={review} title={t(`pull.review.${review}` as Key)}>{t(`pull.review.short.${review}` as Key)}</span>
}

const hue = (s: string): number => 1 + ([...s].reduce((n, c) => n + c.charCodeAt(0), 0) % 8)
/** Avatars are initials in a colour taken from the login: the app never loads an image from another origin. */
export function Person({ actor, size = 16, label = true }: { actor: Actor | null; size?: number; label?: boolean }) {
  const login = actor?.login ?? 'ghost'
  return (
    <span className="pull-person" title={actor?.name && actor.name !== login ? `${actor.name} (@${login})` : login}>
      <Avatar name={login} color={hue(login)} size={size} />
      {label && <span className="pull-person-name">{login}</span>}
    </span>
  )
}

export function LabelChip({ label, onRemove }: { label: PullLabel; onRemove?: () => void }) {
  const t = useT()
  const c = labelColor(label.color)
  return (
    <span className="pull-label" title={label.description ?? undefined} style={c ? ({ '--c': c } as React.CSSProperties) : undefined}>
      {label.name}
      {onRemove && <button type="button" className="pull-label-x" aria-label={t('pull.label.remove', { name: label.name })} onClick={onRemove}><XIcon size={10} /></button>}
    </span>
  )
}

/** No animation: a loading mark that repaints nothing. */
export const Spinner = () => <span className="pull-dots" aria-hidden="true">…</span>

export const Alert = ({ children }: { children: React.ReactNode }) => <p className="pull-alert" role="alert"><AlertIcon size={14} />{children}</p>

/** Static loading skeleton bars (zero idle CPU, no running animation). */
export function PullSkeleton({ rows = 3, label }: { rows?: number; label: string }) {
  return (
    <div className="pull-skel" role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="pull-skel-row" aria-hidden="true">
          <span className="pull-skel-line" />
          <span className="pull-skel-line short" />
        </div>
      ))}
    </div>
  )
}

/** Static loading skeleton for the detail view (header + body lines). */
export function PullDetailSkeleton({ label }: { label: string }) {
  return (
    <div className="pull-skel-detail" role="status" aria-label={label}>
      <div className="pull-skel-head" aria-hidden="true">
        <span className="pull-skel-line title" />
        <span className="pull-skel-line short" />
      </div>
      <div className="pull-skel" aria-hidden="true">
        <span className="pull-skel-line" />
        <span className="pull-skel-line med" />
        <span className="pull-skel-line short" />
      </div>
    </div>
  )
}

/** Two clicks: the first arms the button (its label changes), the second within four seconds runs it. */
export function useConfirm(): { armed: string | null; click(key: string, run: () => void): void } {
  const [armed, setArmed] = useState<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])
  return {
    armed,
    click(key, run) {
      if (timer.current) clearTimeout(timer.current)
      if (armed === key) {
        setArmed(null)
        run()
        return
      }
      setArmed(key)
      timer.current = setTimeout(() => setArmed(null), 4_000)
    },
  }
}

/** "2 min", "3 h", "5 d": the age of an ISO time. */
export function useAgo(): (iso: string | number | null | undefined) => string {
  const { lang } = usePrefs()
  return (iso) => {
    const at = typeof iso === 'number' ? iso : Date.parse(iso ?? '')
    return Number.isFinite(at) ? ago(at, Date.now(), lang) : ''
  }
}
