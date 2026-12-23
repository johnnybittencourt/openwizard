// Shared left-aligned empty state for pages and panels: first-use, no-results, and error variants.
import type { ReactNode } from 'react'
import { useT } from './i18n.js'
import './empty-state.css'

export type EmptyStateVariant = 'first-use' | 'no-results' | 'error'

export type EmptyStateProps = {
  icon?: ReactNode
  meta?: string
  title: string
  hint?: string
  variant?: EmptyStateVariant
  action?: ReactNode
  actionLabel?: string
  onAction?: () => void
  actionTestId?: string
  testid?: string
  className?: string
  compact?: boolean
  bare?: boolean
}

export function EmptyState({
  icon,
  meta,
  title,
  hint,
  variant = 'first-use',
  action,
  actionLabel,
  onAction,
  actionTestId,
  testid = 'empty-state',
  className,
  compact = false,
  bare = false,
}: EmptyStateProps) {
  const t = useT()
  const btnLabel = actionLabel ?? (variant === 'error' ? t('common.retry') : undefined)
  return (
    <div
      className={className ? `empty-state ${className}` : 'empty-state'}
      data-variant={variant}
      data-compact={compact || undefined}
      data-bare={bare || undefined}
      data-testid={testid}
      role={variant === 'error' ? 'alert' : undefined}
    >
      {icon && <span className="empty-state-icon" aria-hidden="true">{icon}</span>}
      <div className="empty-state-body">
        {meta && <span className="empty-state-meta">{meta}</span>}
        <p className="empty-state-title">{title}</p>
        {hint && <p className="empty-state-hint">{hint}</p>}
        {(action || (onAction && btnLabel)) && (
          <div className="empty-state-actions">
            {action}
            {onAction && btnLabel && (
              <button
                type="button"
                className={variant === 'no-results' ? 'btn primary empty-state-btn' : 'btn empty-state-btn'}
                data-testid={actionTestId}
                onClick={onAction}
              >
                {btnLabel}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
