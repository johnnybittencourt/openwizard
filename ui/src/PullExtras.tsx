// Two things a pull request or merge request carries beside its text: the reactions on a description or a comment (GitHub and GitLab both
// have them), and the stack of pull requests a GitHub one may sit in. Both write through /api/pulls and read again after.
import { useState } from 'react'
import { applyPendingReactions, pullHash, REACTIONS, REACTION_EMOJI, type PullStack, type Reaction, type ReactionContent } from '../../shared/pulls.js'
import type { Key } from '../../shared/i18n/index.js'
import { Pop } from './App.js'
import { PullRequestIcon } from './icons.js'
import { StateGlyph, usePullT } from './PullBits.js'
import { write, type Ref } from './pullsApi.js'
import { toast } from './store.js'

const signature = (rs: readonly Reaction[]): string => rs.map((r) => `${r.content}:${r.count}:${r.viewerHasReacted ? 1 : 0}`).join(' ')
const EMPTY: ReadonlyMap<ReactionContent, boolean> = new Map()

/** The reactions on one thing, a press showing at once until the host's own answer replaces it. `subjectId`: what is reacted to (none: the description). */
export function ReactionBar({ reactions, canReact, subjectId, at, onChanged }: { reactions: readonly Reaction[]; canReact: boolean; subjectId?: string | null; at: Ref; onChanged(): void }) {
  const t = usePullT()
  const [pending, setPending] = useState<{ sig: string; values: ReadonlyMap<ReactionContent, boolean> }>({ sig: '', values: EMPTY })
  const sig = signature(reactions)
  const values = pending.sig === sig ? pending.values : EMPTY
  const shown = applyPendingReactions(reactions, values)
  const toggle = async (content: ReactionContent, reacted: boolean) => {
    setPending({ sig, values: new Map([...values, [content, reacted]]) })
    const f = await write('reaction', { ...at, ...(subjectId ? { subjectId } : {}), content, reacted })
    if (f) {
      setPending((p) => { const next = new Map(p.values); next.delete(content); return { sig: p.sig, values: next } })
      return void toast({ text: t('pull.react.failed'), ...(f.text ? { error: f.text } : {}) })
    }
    onChanged()
  }
  if (!shown.length && !canReact) return null
  const name = (c: ReactionContent) => t(`pull.react.name.${c}` as Key)
  const tip = (r: Reaction) => {
    const who = [...(r.viewerHasReacted ? [t('pull.react.you')] : []), ...r.actors].slice(0, 3)
    const more = r.count - who.length
    return `${name(r.content)}: ${[...who, ...(more > 0 ? [t('pull.react.more', { n: more })] : [])].join(', ')}`
  }
  return (
    <div className="pull-reactions" data-testid="pull-reactions">
      {shown.map((r) => (
        <button key={r.content} type="button" className="pull-reaction" aria-pressed={r.viewerHasReacted} aria-label={`${name(r.content)}, ${r.count}`} title={tip(r)} disabled={!canReact} onClick={() => void toggle(r.content, !r.viewerHasReacted)}>
          <span aria-hidden="true">{REACTION_EMOJI[r.content]}</span><span className="pull-reaction-n">{r.count}</span>
        </button>
      ))}
      {canReact && (
        <Pop className="pull-reaction pull-reaction-add" label={t('pull.react.add')} width={300} align="left" button={<span aria-hidden="true">☺+</span>}>
          {(close) => (
            <div className="pull-reaction-picker" role="menu">
              {REACTIONS.map((c) => {
                const on = shown.find((r) => r.content === c)?.viewerHasReacted ?? false
                return <button key={c} type="button" role="menuitemcheckbox" aria-checked={on} aria-label={name(c)} title={name(c)} className="menu-item pull-reaction-pick" onClick={() => (close(), void toggle(c, !on))}><span aria-hidden="true">{REACTION_EMOJI[c]}</span></button>
              })}
            </div>
          )}
        </Pop>
      )}
    </div>
  )
}

/** "2/3": where a pull request sits in its GitHub stack; opened, the layers from the top down, each one opening its own page. */
export function StackMenu({ stack, repo }: { stack: PullStack; repo: string }) {
  const t = usePullT()
  return (
    <Pop className="pull-stack" label={t('pull.stack.label', { n: stack.number, pos: stack.position, size: stack.layers.length })} testid="pull-stack" width={300} align="left"
      button={<><PullRequestIcon size={12} />{stack.position}/{stack.layers.length}</>}>
      {(close) => (
        <div className="menu" role="menu">
          <p className="label">{t('pull.stack.title', { n: stack.number })}</p>
          {[...stack.layers].reverse().map((l) => (
            <a key={l.number} role="menuitem" className="menu-item pull-stack-layer" aria-current={l.number === stack.layers[stack.position - 1]?.number ? 'true' : undefined} href={pullHash({ repo, number: l.number })} onClick={close}>
              <StateGlyph state={l.state} draft={l.draft} /><span className="menu-label"><span className="pull-num-text">#{l.number}</span> {l.title ?? l.headBranch}</span>
            </a>
          ))}
          <p className="label muted">↳ {t('pull.stack.base', { base: stack.base })}</p>
        </div>
      )}
    </Pop>
  )
}
