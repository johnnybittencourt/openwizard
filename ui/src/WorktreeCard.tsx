// The first row of a worktree conversation: what was set up (branch, folder, base), where it lives, and what did not come along.
import { useState } from 'react'
import type { ActionView, MessageView } from '../../shared/views.js'
import { useT } from './i18n.js'
import { CheckIcon, CopyIcon, GitBranchIcon } from './icons.js'
import { openChatTarget, openChatTargetMenu } from './openChatTarget.js'
import { copyText, runAction, useConvMeta } from './store.js'

type Params = { branch?: string; base?: string; path?: string; deps?: number }

export function WorktreeCard({ m, convId }: { m: MessageView; convId: string }) {
  const t = useT()
  const p = (m.meta as { params?: Params }).params ?? {}
  const seen = useConvMeta(convId)?.actions.install // action.changed, this session
  const [started, setStarted] = useState<ActionView | 'starting' | null>(null)
  const mine = started === 'starting' ? null : started
  const a = mine && (mine.startedAt ?? 0) > (seen?.startedAt ?? -1) ? mine : (seen ?? null) // the newest run says
  const running = started === 'starting' || a?.state === 'running'
  const installed = a?.state === 'exited' && a.code === 0
  // Instalar runs the project's install action (its output is in the Terminal tab); a refusal says why in a toast.
  const install = async () => {
    setStarted('starting')
    setStarted(await runAction(convId, 'install'))
  }
  const copy = () => copyText(p.path ?? '', 'common.pathCopied')

  return (
    <section className="wtc" data-testid="worktree-card" aria-label={t('notice.worktree')}>
      <h3 className="wtc-title"><GitBranchIcon size={14} /> {t('notice.worktree')}</h3>
      <ul className="wtc-steps">
        <li><CheckIcon size={14} /><span>{t('wtc.branch')}</span><code className="wtc-val">{p.branch}</code></li>
        <li><CheckIcon size={14} /><span>{t('wtc.folder')}</span><span className="wtc-val">{t('wtc.from')} <code>{p.base}</code></span></li>
      </ul>
      <div className="wtc-path">
        {p.path ? (
          <button
            type="button"
            className="wtc-path-btn"
            title={p.path}
            onClick={() => openChatTarget({ convId, target: `${p.path!.replace(/[\\/]+$/, '')}/` })}
            onContextMenu={(e) => openChatTargetMenu(e, { convId, target: `${p.path!.replace(/[\\/]+$/, '')}/` })}
          >
            <code>{p.path}</code>
          </button>
        ) : <code />}
        <button type="button" className="tl-act" aria-label={t('panel.copyPath')} title={t('panel.copyPath')} onClick={() => void copy()}><CopyIcon size={14} /></button>
      </div>
      <p className="wtc-note">{t('wtc.note')}</p>
      {!!p.deps && !installed && (
        <div className="wtc-deps">
          <span>{t('wtc.deps')}</span>
          <button type="button" className="btn" disabled={running} onClick={() => void install()}>{t(running ? 'wtc.installing' : 'wtc.install')}</button>
        </div>
      )}
    </section>
  )
}
