// Shared presentational notice for both app updates and provider CLI updates:
// one visual language across the sidebar strip, the sidebar footer pill and the Providers settings cards.
// No continuous idle animation: the progress ring is a static conic arc when a percentage is known, or a CSS spinner
// only while actively checking/updating (disabled under reduced motion).
import type { CSSProperties } from 'react'
import { external } from './GitChip.js'
import { AlertIcon, CheckIcon, DownloadIcon, ExternalLinkIcon, RefreshIcon, XIcon } from './icons.js'
import './update.css'

export type UpdateNoticeState = 'idle' | 'checking' | 'available' | 'running' | 'ready' | 'done' | 'failed' | 'unchanged'

export type UpdateNoticeNotes = {
  title: string
  subtitle?: string
  heading?: string
  items: readonly string[]
  link?: { label: string; url: string }
}

export type UpdateNoticeAction = {
  label: string
  title?: string
  onClick(): void
  disabled?: boolean
  primary?: boolean
  testid?: string
}

export type UpdateNoticeLink = {
  label: string
  href: string
  external?: boolean
  title?: string
  testid?: string
}

export type UpdateNoticeProps = {
  variant: 'strip' | 'inline' | 'icon' | 'pill'
  state: UpdateNoticeState
  label: string
  title?: string
  href?: string
  /** 0..100 renders a static progress ring; null/undefined while running renders an indeterminate ring. */
  progress?: number | null
  action?: UpdateNoticeAction
  secondaryLink?: UpdateNoticeLink
  onDismiss?: () => void
  dismissLabel?: string
  notes?: UpdateNoticeNotes
  onIconClick?: () => void
  iconDisabled?: boolean
  testid?: string
  iconTestid?: string
  notesTestid?: string
}

function StatusGlyph({ state, progress, size }: { state: UpdateNoticeState; progress?: number | null; size: number }) {
  if (state === 'running' && typeof progress === 'number') {
    const pct = Math.max(0, Math.min(100, Math.round(progress)))
    return <span className="updn-ring updn-pct" style={{ '--pct': `${pct}%`, width: size, height: size } as CSSProperties} role="img" aria-label={`${pct}%`} />
  }
  if (state === 'checking' || state === 'running') {
    return <span className="updn-ring updn-spin" style={{ width: size, height: size }} aria-hidden="true" />
  }
  if (state === 'ready' || state === 'done') return <CheckIcon size={size} />
  if (state === 'failed') return <AlertIcon size={size} />
  if (state === 'available' || state === 'unchanged') return <DownloadIcon size={size} />
  return <RefreshIcon size={size} />
}

function NotesCard({ notes, testid }: { notes: UpdateNoticeNotes; testid?: string }) {
  return (
    <div className="updn-notes" role="tooltip" data-testid={testid}>
      <p className="updn-notes-title">{notes.title}</p>
      {notes.subtitle && <p className="updn-notes-sub">{notes.subtitle}</p>}
      {notes.items.length > 0 && (
        <>
          {notes.heading && <h3 className="updn-notes-head">{notes.heading}</h3>}
          <ul>{notes.items.map((item, i) => <li key={i}>{item}</li>)}</ul>
        </>
      )}
      {notes.link && (
        <a className="updn-notes-link" href={notes.link.url} onClick={(e) => (e.preventDefault(), external(notes.link!.url))}>
          {notes.link.label}<ExternalLinkIcon size={11} />
        </a>
      )}
    </div>
  )
}

export function UpdateNotice({
  variant,
  state,
  label,
  title,
  href,
  progress,
  action,
  secondaryLink,
  onDismiss,
  dismissLabel,
  notes,
  onIconClick,
  iconDisabled,
  testid,
  iconTestid,
  notesTestid,
}: UpdateNoticeProps) {
  const hasNotes = Boolean(notes && (notes.items.length > 0 || notes.link))
  const busy = state === 'checking' || state === 'running'

  if (variant === 'icon') {
    return (
      <span className="updn updn-icon-wrap" data-variant="icon" data-state={state} data-testid={testid}>
        <button
          type="button"
          className="icon-btn updn-icon-btn"
          data-testid={iconTestid}
          aria-label={label}
          aria-disabled={iconDisabled || busy || undefined}
          aria-busy={busy || undefined}
          title={hasNotes ? undefined : (title ?? label)}
          onClick={onIconClick}
        >
          <StatusGlyph state={state} progress={progress} size={16} />
        </button>
        {hasNotes && notes && <NotesCard notes={notes} testid={notesTestid} />}
      </span>
    )
  }

  const glyphSize = variant === 'pill' ? 14 : 14
  const body = (
    <>
      <StatusGlyph state={state} progress={progress} size={glyphSize} />
      <span className="updn-label">{label}</span>
    </>
  )

  return (
    <div className="updn" data-variant={variant} data-state={state} data-testid={testid} role="status">
      {href ? (
        <a className="updn-main" href={href} title={hasNotes ? undefined : (title ?? label)}>
          {body}
        </a>
      ) : onIconClick ? (
        <button
          type="button"
          className="updn-main updn-main-btn"
          data-testid={iconTestid}
          aria-label={label}
          aria-disabled={iconDisabled || busy || undefined}
          aria-busy={busy || undefined}
          title={hasNotes ? undefined : (title ?? label)}
          onClick={onIconClick}
        >
          {body}
        </button>
      ) : (
        <div className="updn-main" title={hasNotes ? undefined : (title ?? label)}>
          {body}
        </div>
      )}
      {action && (
        <button
          type="button"
          className={action.primary ? 'btn primary updn-action' : 'btn updn-action'}
          data-testid={action.testid}
          title={action.title}
          disabled={action.disabled}
          onClick={action.onClick}
        >
          {action.label}
        </button>
      )}
      {secondaryLink && (
        <a
          className="updn-ext"
          href={secondaryLink.href}
          data-testid={secondaryLink.testid}
          title={secondaryLink.title ?? secondaryLink.label}
          onClick={secondaryLink.external ? (e) => (e.preventDefault(), external(secondaryLink.href)) : undefined}
        >
          <span>{secondaryLink.label}</span>
          {secondaryLink.external && <ExternalLinkIcon size={11} />}
        </a>
      )}
      {onDismiss && dismissLabel && (
        <button
          type="button"
          className="icon-btn updn-x"
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={onDismiss}
        >
          <XIcon size={12} />
        </button>
      )}
      {hasNotes && notes && <NotesCard notes={notes} testid={notesTestid} />}
    </div>
  )
}
