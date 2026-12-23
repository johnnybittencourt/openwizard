// Settings → Provedores → one provider's models: the CLI's own list with a favourite star and a shown/hidden switch, plus models
// the person adds by hand (always offered in the model picker), renamed, removed and put in order. Saved in the engine.
import { useMemo, useState, type FormEvent } from 'react'
import { norm } from '../../shared/chat/find.js'
import type { Key } from '../../shared/i18n/index.js'
import { customModelProblem, listModels, moveModel, type ListedModel } from '../../shared/modelPrefs.js'
import { EMPTY_MODEL_PREFS, MODEL_PREFS_MAX, type ModelPrefs, type ProviderStatus } from '../../shared/views.js'
import { command } from './engine.js'
import { useT } from './i18n.js'
import { ArrowDownIcon, ArrowUpIcon, PencilIcon, StarIcon, TrashIcon } from './icons.js'
import { toggleFavModel, usePrefs } from './prefs.js'
import { Switch } from './Settings.js'
import { errorKey } from './status.js'

export function ProviderModels({ p }: { p: ProviderStatus }) {
  const t = useT()
  const { lang, favModels } = usePrefs()
  const prefs = p.modelPrefs ?? EMPTY_MODEL_PREFS
  const [q, setQ] = useState('')
  const [slug, setSlug] = useState('')
  const [name, setName] = useState('')
  const [problem, setProblem] = useState<Key | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const all = useMemo(() => listModels(p.models, prefs), [p.models, prefs])
  const fav = (m: ListedModel) => favModels.includes(`${p.id}:${m.id}`)
  const needle = norm(q, lang).trim()
  const shown = all.filter((m) => !needle || norm(m.name, lang).includes(needle) || norm(m.id, lang).includes(needle))
  const groups: { id: string; label: Key; rows: ListedModel[] }[] = [
    { id: 'fav', label: 'mdl.fav', rows: shown.filter((m) => !m.hidden && fav(m)) },
    { id: 'all', label: 'mdl.all', rows: shown.filter((m) => !m.hidden && !fav(m)) },
    { id: 'hidden', label: 'mdl.hidden', rows: shown.filter((m) => m.hidden) },
  ]
  const save = async (next: ModelPrefs) => {
    const r = await command('models.set', { provider: p.id, prefs: next })
    setProblem(r?.ok ? null : errorKey(r?.code ?? 'offline'))
    return !!r?.ok
  }
  const builtIn = all.filter((m) => !m.custom)
  const allHidden = builtIn.length > 0 && builtIn.every((m) => m.hidden)
  const toggleHidden = (id: string, hide: boolean) => save({ ...prefs, hidden: hide ? [...prefs.hidden, id] : prefs.hidden.filter((x) => x !== id) })
  const add = async (e: FormEvent) => {
    e.preventDefault()
    const why = customModelProblem(slug, p.models, prefs)
    if (why) return setProblem(`mdl.err.${why}`)
    if (await save({ ...prefs, custom: [...prefs.custom, { id: slug.trim(), name: name.trim() || slug.trim() }] })) (setSlug(''), setName(''))
  }
  const rename = (id: string) => {
    const next = draft.trim()
    setEditing(null)
    if (next) void save({ ...prefs, custom: prefs.custom.map((c) => (c.id === id ? { ...c, name: next.slice(0, MODEL_PREFS_MAX.name) } : c)) })
  }
  const remove = (id: string) => void save({ ...prefs, custom: prefs.custom.filter((c) => c.id !== id), order: prefs.order.filter((x) => x !== id) })
  const move = (id: string, dir: -1 | 1) => void save({ ...prefs, order: moveModel(all.map((m) => m.id), id, dir) })
  return (
    <div className="mdl" data-testid={`models-${p.id}`}>
      <p className="muted mdl-note">{t('mdl.desc')}</p>
      <div className="mdl-tools">
        <input className="set-text mdl-filter" type="search" value={q} placeholder={t('mdl.filter')} aria-label={t('mdl.filter')} spellCheck={false} onChange={(e) => setQ(e.target.value)} />
        {builtIn.length > 0 && (
          <button type="button" className="btn" data-testid="mdl-toggle-all" onClick={() => void save({ ...prefs, hidden: allHidden ? [] : builtIn.map((m) => m.id) })}>
            {t(allHidden ? 'mdl.enableAll' : 'mdl.disableAll')}
          </button>
        )}
      </div>
      {!all.length && <p className="muted">{t('mdl.empty')}</p>}
      {all.length > 0 && !shown.length && <p className="muted">{t('mdl.none')}</p>}
      {groups.filter((g) => g.rows.length).map((g, gi) => (
        <div key={g.id} className="mdl-group" data-group={g.id}>
          {(gi > 0 || g.id !== 'all') && <h4 className="mdl-group-title">{t(g.label)}</h4>}
          {g.rows.map((m) => {
            const i = all.findIndex((x) => x.id === m.id)
            return (
              <div key={m.id} className="mdl-row" data-testid="mdl-row" data-hidden={m.hidden || undefined}>
                <button type="button" className="icon-btn" aria-pressed={fav(m)} aria-label={t(fav(m) ? 'mdl.favRemove' : 'mdl.favAdd', { name: m.name })}
                  title={t(fav(m) ? 'mdl.favRemove' : 'mdl.favAdd', { name: m.name })} onClick={() => toggleFavModel(`${p.id}:${m.id}`)}><StarIcon size={14} filled={fav(m)} /></button>
                <span className="mdl-name">
                  {editing === m.id
                    ? <input autoFocus className="set-text" value={draft} maxLength={MODEL_PREFS_MAX.name} aria-label={t('mdl.edit')} onChange={(e) => setDraft(e.target.value)} onBlur={() => rename(m.id)}
                        onKeyDown={(e) => (e.key === 'Enter' ? rename(m.id) : e.key === 'Escape' && setEditing(null))} />
                    : <><span className="mdl-label">{m.name}</span>{m.name !== m.id && <code className="mdl-id muted">{m.id}</code>}</>}
                </span>
                {m.custom
                  ? <span className="set-chip mdl-custom" title={t('mdl.customShown')}>{t('mdl.custom')}</span>
                  : <Switch testid="mdl-shown" label={t(m.hidden ? 'mdl.hiddenLabel' : 'mdl.shown')} on={!m.hidden} onChange={(on) => void toggleHidden(m.id, !on)} />}
                <button type="button" className="icon-btn" aria-label={t('mdl.up')} title={t('mdl.up')} disabled={i <= 0} onClick={() => move(m.id, -1)}><ArrowUpIcon size={14} /></button>
                <button type="button" className="icon-btn" aria-label={t('mdl.down')} title={t('mdl.down')} disabled={i >= all.length - 1} onClick={() => move(m.id, 1)}><ArrowDownIcon size={14} /></button>
                {m.custom && <button type="button" className="icon-btn" aria-label={t('mdl.edit')} title={t('mdl.edit')} onClick={() => (setDraft(m.name), setEditing(m.id))}><PencilIcon size={14} /></button>}
                {m.custom && <button type="button" className="icon-btn" data-testid="mdl-remove" aria-label={t('mdl.remove')} title={t('mdl.remove')} onClick={() => remove(m.id)}><TrashIcon size={14} /></button>}
              </div>
            )
          })}
        </div>
      ))}
      <form className="mdl-add" onSubmit={(e) => void add(e)} data-testid="mdl-add">
        <input className="set-text" value={slug} placeholder={t('mdl.slug')} aria-label={t('mdl.slug')} spellCheck={false} maxLength={MODEL_PREFS_MAX.id} onChange={(e) => (setSlug(e.target.value), setProblem(null))} />
        <input className="set-text" value={name} placeholder={t('mdl.name')} aria-label={t('mdl.name')} maxLength={MODEL_PREFS_MAX.name} onChange={(e) => setName(e.target.value)} />
        <button type="submit" className="btn" disabled={prefs.custom.length >= MODEL_PREFS_MAX.custom}>{t('mdl.add')}</button>
        {problem && <span className="pop-error" role="alert">{t(problem)}</span>}
      </form>
    </div>
  )
}
