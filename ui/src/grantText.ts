// What an "allow in this chat" covers, in the person's words (ADR-058): the button, its hint and the line in the access menu.
import { middleEllipsis } from '../../shared/chat/tools.js'
import type { GrantView } from '../../shared/views.js'
import type { useT } from './i18n.js'

export function grantText(g: GrantView, t: ReturnType<typeof useT>): { button: string; hint: string; line: string } {
  const what = g.kind === 'command' ? `${g.text}${g.more ? ' …' : ''}` : g.text ?? ''
  const line = g.kind === 'command' ? what : t(`card.covers.${g.kind}`, { what })
  return {
    line,
    button: g.kind === 'command' ? (what.length <= 28 && !what.includes('\n') ? t('card.chat.command', { what }) : t('card.chat.long')) : t(`card.chat.${g.kind}`, { what }),
    hint: t('card.chatHint', { what: g.kind === 'command' ? t(g.more ? 'card.covers.starts' : 'card.covers.command', { what: middleEllipsis(g.text ?? '', 80) }) : line }),
  }
}
