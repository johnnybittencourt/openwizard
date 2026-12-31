// The switch that lets a chat go on by itself when its pull request has news, wherever the pull request of a chat is shown.
import { useState } from 'react'
import { PR_WAKES } from '../../shared/pulls.js'
import type { ConversationPrView } from '../../shared/views.js'
import { enc, postJson } from './engine.js'
import { usePullT } from './PullBits.js'
import { Switch } from './Settings.js'
import { errorKey } from './status.js'
import { toast, useEngineState } from './store.js'

export function PrWake({ convId, prs }: { convId: string; prs: ConversationPrView[] }) {
  const t = usePullT()
  const guest = !!useEngineState()?.caller?.guest
  const [busy, setBusy] = useState(false)
  if (guest || !prs.some((p) => !p.state || p.state === 'open')) return null
  const wake = prs[0]!.wake
  const set = async (on: boolean) => {
    setBusy(true)
    const r = await postJson(`/api/conversations/${enc(convId)}/prs/wake`, { on })
    setBusy(false)
    if (r.code) toast({ text: t(errorKey(r.code)) })
  }
  return (
    <div className="pr-wake" data-testid="pr-wake">
      <span className="pr-wake-title">{t('prs.wake.title')}</span>
      <Switch testid="pr-wake-switch" label={t('prs.wake.title')} on={!!wake} disabled={busy} onChange={(on) => void set(on)} />
      <span className={wake === 'paused' ? 'pr-wake-hint pr-wake-paused' : 'pr-wake-hint muted'}>{t(wake === 'paused' ? 'prs.wake.paused' : 'prs.wake.hint', { n: PR_WAKES })}</span>
    </div>
  )
}
