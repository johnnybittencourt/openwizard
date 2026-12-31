// Someone else saved what is being edited here: what they saved is shown, what was typed stays in its field, and nothing is
// written until the person picks one. The note, the card and the task sheet show the same thing.
import { useT } from './i18n.js'
import './conflict.css'

export function Conflict({ theirs, onTheirs, onMine, testids }: { theirs: string; onTheirs(): void; onMine(): void; testids: [theirs: string, mine: string] }) {
  const t = useT()
  return (
    <div className="conflict" role="alert" data-testid="conflict">
      <p className="conflict-say">{t('conflict.say')}</p>
      <p className="muted">{t('conflict.now')}</p>
      <pre className="conflict-text" data-testid="conflict-text" tabIndex={0}>{theirs.trim() || t('conflict.empty')}</pre>
      <div className="conflict-pick">
        <button type="button" className="btn" data-testid={testids[0]} onClick={onTheirs}>{t('conflict.theirs')}</button>
        <button type="button" className="btn" data-testid={testids[1]} onClick={onMine}>{t('conflict.mine')}</button>
      </div>
    </div>
  )
}
