// Desktop environment switcher in the sidebar header: switch between "Este computador" and remote OpenWizard servers.
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type MouseEvent } from 'react'
import { BRAND } from '../../shared/brand.js'
import type { Key, Lang } from '../../shared/i18n/index.js'
import { Pop } from './App.js'
import { useT } from './i18n.js'
import { CheckIcon, ChevronDownIcon, LaptopIcon, MoreIcon, PlusIcon, XIcon } from './icons.js'
import { usePrefs, type Env, type EnvList } from './prefs.js'
import { useStore } from './store.js'

export const guideUrl = (lang: Lang) =>
  `https://github.com/${BRAND.releases.owner}/${BRAND.releases.repo}/blob/main/docs/user/${lang === 'en' ? 'remote-server' : 'servidor-remoto'}.md`

function hostFromUrl(raw: string): string {
  try {
    const u = new URL(raw.trim())
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host : ''
  } catch {
    return ''
  }
}

function envErrorKey(code: string | undefined): Key {
  if (code === 'invalid_link') return 'env.err.invalid_link'
  if (code === 'invalid_pair_path') return 'env.err.invalid_pair_path'
  if (code === 'name_required') return 'env.err.name_required'
  return 'env.err.failed'
}

export function EnvSwitcher({ compact = false }: { compact?: boolean } = {}) {
  const t = useT()
  const reachable = useStore((app) => !app.offline && !!app.state)
  const api = window.desktop?.envs
  const [data, setData] = useState<EnvList>({ current: 'local', items: [] })
  const [adding, setAdding] = useState(false)
  const [renaming, setRenaming] = useState<Env | null>(null)

  const refresh = useCallback(async () => {
    if (!api) return
    try {
      const next = await api.list()
      if (next) setData(next)
    } catch {
      // Desktop bridge handler absent (e.g. smoke harness): stay on local default.
    }
  }, [api])

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!api) return null

  const activeEnv = data.current === 'local' ? null : (data.items.find((x) => x.id === data.current) ?? null)
  const isRemote = activeEnv !== null
  const label = activeEnv ? activeEnv.name : t('env.local')
  const title = activeEnv ? `${activeEnv.name}${activeEnv.origin ? ` · ${activeEnv.origin}` : ''}` : t('env.local')

  return (
    <>
      <Pop
        className={
          compact
            ? (isRemote ? 'env-switch env-switch-compact env-remote' : 'icon-btn env-switch-compact')
            : (isRemote ? 'env-switch env-remote' : 'env-switch')
        }
        testid="env-switch"
        align={compact ? 'right' : 'left'}
        width={264}
        label={t('env.switchLabel')}
        title={title}
        button={
          compact && !isRemote ? (
            <span className="env-compact-icon">
              <LaptopIcon size={14} />
              <span className="env-dot" data-ok={reachable || undefined} aria-hidden="true" />
            </span>
          ) : (
            <>
              <span className="env-dot" data-ok={reachable || undefined} aria-hidden="true" />
              <span className="env-name">{label}</span>
              <ChevronDownIcon size={12} />
            </>
          )
        }
      >
        {(close) => (
          <EnvMenu
            // Someone else's project opens from "Compartilhados comigo", which checks its host and brings its own session.
            data={{ ...data, items: data.items.filter((x) => !x.shared || x.id === data.current) }}
            manage={!!api.add}
            onRefresh={refresh}
            onSwitch={(id) => {
              close()
              void api.switch(id).catch(() => {})
            }}
            onRename={(env) => {
              close()
              setRenaming(env)
            }}
            onRemove={async (env) => {
              if (!confirm(t('env.removeAsk', { name: env.name }))) return
              await api.remove?.(env.id).catch(() => {})
              await refresh()
            }}
            onAdd={() => {
              close()
              setAdding(true)
            }}
          />
        )}
      </Pop>
      {adding && <AddEnvDialog onClose={() => setAdding(false)} />}
      {renaming && (
        <RenameEnvDialog
          env={renaming}
          onClose={() => setRenaming(null)}
          onSaved={() => {
            setRenaming(null)
            void refresh()
          }}
        />
      )}
    </>
  )
}

function EnvMenu({
  data,
  manage,
  onRefresh,
  onSwitch,
  onRename,
  onRemove,
  onAdd,
}: {
  data: EnvList
  /** Only this computer's own page adds, renames and removes servers. */
  manage: boolean
  onRefresh(): Promise<void>
  onSwitch(id: string): void
  onRename(env: Env): void
  onRemove(env: Env): Promise<void>
  onAdd(): void
}) {
  const t = useT()
  const [menuFor, setMenuFor] = useState<string | null>(null)

  useEffect(() => {
    void onRefresh()
  }, [onRefresh])

  return (
    <div className="menu env-menu" role="menu" aria-label={t('env.switchLabel')}>
      <button
        type="button"
        className="menu-item env-item"
        role="menuitemradio"
        aria-checked={data.current === 'local'}
        data-testid="env-item-local"
        onClick={() => onSwitch('local')}
      >
        <span className="menu-check" aria-hidden="true">
          {data.current === 'local' && <CheckIcon size={14} />}
        </span>
        <span className="env-item-main">
          <span className="env-item-name">{t('env.local')}</span>
        </span>
      </button>

      {data.items.map((env) => {
        const active = data.current === env.id
        const host = env.origin && (hostFromUrl(env.origin) || env.origin)
        const expanded = menuFor === env.id
        return (
          <div key={env.id} className="env-entry">
            <div className="env-row">
              <button
                type="button"
                className="menu-item env-item"
                role="menuitemradio"
                aria-checked={active}
                data-testid={`env-item-${env.id}`}
                onClick={() => onSwitch(env.id)}
              >
                <span className="menu-check" aria-hidden="true">
                  {active && <CheckIcon size={14} />}
                </span>
                <span className="env-item-main">
                  <span className="env-item-name">{env.name}</span>
                  {host && <span className="env-item-host">{host}</span>}
                </span>
              </button>
              {manage && <button
                type="button"
                className="icon-btn env-more"
                aria-label={t('env.actions', { name: env.name })}
                aria-expanded={expanded}
                data-testid={`env-more-${env.id}`}
                onClick={() => setMenuFor(expanded ? null : env.id)}
              >
                <MoreIcon size={14} />
              </button>}
            </div>
            {expanded && (
              <div className="env-row-actions">
                <button
                  type="button"
                  className="env-row-act"
                  data-testid={`env-rename-${env.id}`}
                  onClick={() => onRename(env)}
                >
                  {t('env.rename')}
                </button>
                <button
                  type="button"
                  className="env-row-act danger"
                  data-testid={`env-remove-${env.id}`}
                  onClick={() => void onRemove(env)}
                >
                  {t('env.remove')}
                </button>
              </div>
            )}
          </div>
        )
      })}

      <div className="env-sep" role="separator" />
      {manage ? <button
        type="button"
        className="menu-item env-add-btn"
        role="menuitem"
        data-testid="env-add-open"
        onClick={onAdd}
      >
        <PlusIcon size={14} />
        <span>{t('env.connectServer')}</span>
      </button> : <p className="muted env-guide" data-testid="env-manage-local">{t('env.manageLocal')}</p>}
    </div>
  )
}

function AddEnvDialog({ onClose }: { onClose(): void }) {
  const t = useT()
  const { lang } = usePrefs()
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const [link, setLink] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Key | null>(null)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (!d.open) d.showModal()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const onBackdrop = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose()
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const api = window.desktop?.envs
    if (!api?.add) return
    setBusy(true)
    setErr(null)
    try {
      const res = await api.add(link.trim(), name.trim() || undefined)
      if (res?.ok) {
        onClose()
        return
      }
      setErr(envErrorKey(res?.error))
    } catch {
      setErr('env.err.failed')
    } finally {
      setBusy(false)
    }
  }

  const derivedHost = hostFromUrl(link)

  return (
    <dialog
      ref={ref}
      className="env-dialog"
      data-testid="env-add-dialog"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onClick={onBackdrop}
    >
      <form className="env-dialog-form" onSubmit={(e) => void submit(e)}>
        <header className="env-dialog-head">
          <h2 id={titleId} className="env-dialog-title">{t('env.addTitle')}</h2>
          <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </header>
        <div className="env-dialog-body">
          <label className="field">
            <span className="row-title">{t('env.linkLabel')}</span>
            <input
              data-testid="env-add-link"
              type="url"
              autoFocus
              spellCheck={false}
              value={link}
              placeholder={t('env.linkPh')}
              disabled={busy}
              onChange={(e) => {
                setLink(e.target.value)
                setErr(null)
              }}
            />
          </label>
          <label className="field">
            <span className="row-title">{t('env.nameLabel')}</span>
            <input
              data-testid="env-add-name"
              maxLength={80}
              value={name}
              placeholder={derivedHost || t('env.namePh')}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <p className="muted env-guide">
            {t('env.guideHint')}{' '}
            <a className="link-btn" href={guideUrl(lang)} target="_blank" rel="noreferrer">
              {t('env.guideLink')}
            </a>
          </p>
          {err && <p className="pop-error" role="alert" data-testid="env-add-error">{t(err)}</p>}
        </div>
        <footer className="env-dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="env-add-submit" disabled={busy || !link.trim()}>
            {t(busy ? 'env.connecting' : 'env.connect')}
          </button>
        </footer>
      </form>
    </dialog>
  )
}

function RenameEnvDialog({ env, onClose, onSaved }: { env: Env; onClose(): void; onSaved(): void }) {
  const t = useT()
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(env.name)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<Key | null>(null)

  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (!d.open) d.showModal()
    return () => {
      if (d.open) d.close()
    }
  }, [])

  const onBackdrop = (e: MouseEvent<HTMLDialogElement>) => {
    if (busy || e.target !== e.currentTarget) return
    const r = e.currentTarget.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) onClose()
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    const api = window.desktop?.envs
    if (!api?.rename) return
    setBusy(true)
    setErr(null)
    try {
      const res = await api.rename(env.id, name.trim())
      if (res?.ok) {
        onSaved()
        return
      }
      setErr(envErrorKey(res?.error))
    } catch {
      setErr('env.err.failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <dialog
      ref={ref}
      className="env-dialog"
      data-testid="env-rename-dialog"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) onClose()
      }}
      onClick={onBackdrop}
    >
      <form className="env-dialog-form" onSubmit={(e) => void submit(e)}>
        <header className="env-dialog-head">
          <h2 id={titleId} className="env-dialog-title">{t('env.rename')}</h2>
          <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} disabled={busy} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </header>
        <div className="env-dialog-body">
          <label className="field">
            <span className="row-title">{t('env.nameLabel')}</span>
            <input
              data-testid="env-rename-input"
              autoFocus
              maxLength={80}
              value={name}
              disabled={busy}
              onChange={(e) => {
                setName(e.target.value)
                setErr(null)
              }}
            />
          </label>
          {err && <p className="pop-error" role="alert">{t(err)}</p>}
        </div>
        <footer className="env-dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="env-rename-submit" disabled={busy || !name.trim()}>
            {t('common.save')}
          </button>
        </footer>
      </form>
    </dialog>
  )
}
