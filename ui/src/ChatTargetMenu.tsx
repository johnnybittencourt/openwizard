// Global right-click context menu for clickable items in conversations (files, folders, PR links, web URLs).
// External browser opening and path/link copying happen ONLY here, never on left-click.
import { useEffect, useSyncExternalStore } from 'react'
import { useT } from './i18n.js'
import { closeChatTargetMenu, getChatTargetMenu, openChatTarget, subscribeChatTargetMenu } from './openChatTarget.js'
import { copyText } from './store.js'

export function ChatTargetMenu() {
  const t = useT()
  const menu = useSyncExternalStore(subscribeChatTargetMenu, getChatTargetMenu)

  useEffect(() => {
    if (!menu) return
    const close = () => closeChatTargetMenu()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    addEventListener('pointerdown', close)
    addEventListener('keydown', onKey)
    addEventListener('blur', close)
    addEventListener('scroll', close, true)
    return () => {
      removeEventListener('pointerdown', close)
      removeEventListener('keydown', onKey)
      removeEventListener('blur', close)
      removeEventListener('scroll', close, true)
    }
  }, [menu])

  if (!menu) return null
  const { parsed } = menu
  const isWeb = parsed.kind === 'url' || parsed.kind === 'pr'
  const left = Math.max(8, Math.min(menu.x, innerWidth - 230))
  const top = Math.max(8, Math.min(menu.y, innerHeight - 140))

  return (
    <div
      className="panel-ctx menu"
      role="menu"
      data-testid="chat-target-menu"
      style={{ left, top }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        data-testid="ctx-open-panel"
        onClick={() => {
          closeChatTargetMenu()
          openChatTarget({ convId: menu.convId, cwd: menu.cwd, target: menu.target, inPanel: true })
        }}
      >
        <span className="menu-label">
          {t(parsed.kind === 'folder' && !parsed.outside ? 'preview.openFolder' : 'preview.openInPanel')}
        </span>
      </button>
      {isWeb && (
        <button
          type="button"
          role="menuitem"
          className="menu-item"
          data-testid="ctx-open-external"
          onClick={() => {
            closeChatTargetMenu()
            window.open(parsed.url, '_blank', 'noopener,noreferrer')
          }}
        >
          <span className="menu-label">{t('preview.openExternal')}</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="menu-item"
        data-testid="ctx-copy"
        onClick={() => {
          closeChatTargetMenu()
          if (isWeb) copyText(parsed.url, 'preview.linkCopied')
          else copyText(menu.target, 'common.pathCopied')
        }}
      >
        <span className="menu-label">{t(isWeb ? 'preview.copyLink' : 'panel.copyPath')}</span>
      </button>
    </div>
  )
}
