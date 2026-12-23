// Stacked compact banners attached to the top of the composer (environment notices first, then attention/limits).
import type { ReactNode } from 'react'
import { useT } from './i18n.js'
import { XIcon } from './icons.js'

export type ComposerBannerVariant = 'default' | 'error' | 'info' | 'success' | 'warning'
export type ComposerBannerGroup = 'environment' | 'attention'

export interface ComposerBannerItem {
  readonly id: string
  readonly variant: ComposerBannerVariant
  readonly group?: ComposerBannerGroup
  readonly testid?: string
  readonly role?: 'alert' | 'status'
  readonly icon: ReactNode
  readonly title: ReactNode
  readonly titleText?: string
  readonly description?: ReactNode
  readonly children?: ReactNode
  readonly actions?: ReactNode
  readonly dismissLabel?: string
  readonly onDismiss?: () => void
}

const GROUPS = ['environment', 'attention'] as const

export function ComposerBannerStack({ items }: { readonly items: readonly ComposerBannerItem[] }) {
  const t = useT()
  const ordered = GROUPS.flatMap((group) => items.filter((item) => (item.group ?? 'attention') === group))
  if (!ordered.length) return null

  return (
    <div className="cb-stack" data-composer-banner-stack="true">
      {ordered.map((item) => {
        const role = item.role ?? (item.variant === 'error' || item.variant === 'warning' ? 'alert' : undefined)
        const closeLabel = item.dismissLabel ?? t('cmp.closeNotice')
        return (
          <div
            key={item.id}
            className="cb-item"
            data-variant={item.variant}
            data-testid={item.testid}
            role={role}
          >
            <div className="cb-row">
              <span className="cb-icon" aria-hidden="true">{item.icon}</span>
              <span className="cb-content">
                <span className="cb-title" title={item.titleText}>{item.title}</span>
                {item.description && <span className="cb-desc">{item.description}</span>}
              </span>
              {(item.actions || item.onDismiss) && (
                <span className="cb-actions">
                  {item.actions}
                  {item.onDismiss && (
                    <button
                      type="button"
                      className="icon-btn cb-dismiss"
                      aria-label={closeLabel}
                      title={closeLabel}
                      onClick={item.onDismiss}
                    >
                      <XIcon size={12} />
                    </button>
                  )}
                </span>
              )}
            </div>
            {item.children && <div className="cb-children">{item.children}</div>}
          </div>
        )
      })}
    </div>
  )
}
