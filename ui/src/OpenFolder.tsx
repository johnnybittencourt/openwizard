// "Abrir pasta": a folder that already exists becomes the project. In the app's own page the system's folder window picks it;
// in a browser or on a paired server there is none, so the path is typed (it is a folder of the machine the engine runs on).
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useT } from './i18n.js'
import { FolderIcon, XIcon } from './icons.js'
import { errorKey } from './status.js'
import { moveProject, openFolderProject } from './store.js'

const OPEN_EVENT = 'openwizard:folder-open'
type Ask = { folder: string; err: string | null; moving?: string /* the project that gets this folder instead of a new one */ }
const take = (folder: string, moving?: string) => (moving ? moveProject(moving, folder) : openFolderProject(folder))

/** Also where a refused folder says why: the new-chat screen has no toasts. */
const ask = (detail: Ask) => void dispatchEvent(new CustomEvent<Ask>(OPEN_EVENT, { detail }))

let picking = false // a double click opens one folder window
export async function openFolder(moving?: string): Promise<void> {
  const pick = window.desktop?.pickFolder
  if (!pick) return ask({ folder: '', err: null, moving })
  if (picking) return
  picking = true
  try {
    const folder = await pick()
    if (!folder) return
    const r = await take(folder, moving)
    if (!r?.ok) ask({ folder, err: r?.code ?? 'offline', moving })
  } finally {
    picking = false
  }
}

export function OpenFolderButton({ name, title }: { name?: string; title?: string }) {
  const t = useT()
  return (
    <button type="button" className="btn open-folder" data-testid="open-folder" title={title} onClick={() => void openFolder()}>
      <FolderIcon size={14} />
      <span className="open-folder-name">{name ?? t('proj.openFolder')}</span>
    </button>
  )
}

/** The path field's host. Mounted once (App). */
export function OpenFolderHost() {
  const [asked, setAsked] = useState<Ask | null>(null)
  useEffect(() => {
    const on = (e: Event) => setAsked((e as CustomEvent<Ask>).detail)
    addEventListener(OPEN_EVENT, on)
    return () => removeEventListener(OPEN_EVENT, on)
  }, [])
  return asked && <FolderDialog initial={asked} onClose={() => setAsked(null)} />
}

function FolderDialog({ initial, onClose }: { initial: Ask; onClose(): void }) {
  const t = useT()
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const act = t(initial.moving ? 'sp.projects.changeFolder' : 'proj.openFolder')
  const [folder, setFolder] = useState(initial.folder)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState(initial.err)
  useEffect(() => ref.current?.showModal(), [])
  // Windows copies a path with quotes around it.
  const path = folder.trim().replace(/^"(.*)"$/, '$1')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || !path) return
    setBusy(true)
    const r = await take(path, initial.moving)
    setBusy(false)
    if (r?.ok) onClose()
    else setErr(r?.code ?? 'offline')
  }
  return (
    <dialog ref={ref} className="env-dialog" data-testid="folder-dialog" aria-labelledby={titleId} onClose={onClose}>
      <form className="env-dialog-form" onSubmit={(e) => void submit(e)}>
        <header className="env-dialog-head">
          <h2 id={titleId} className="env-dialog-title">{act}</h2>
          <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </header>
        <div className="env-dialog-body">
          <label className="field">
            <span className="row-title">{t('proj.folderPath')}</span>
            <input data-testid="folder-path" autoFocus spellCheck={false} value={folder} placeholder={t('proj.folderPathPh')}
              onChange={(e) => (setFolder(e.target.value), setErr(null))} />
          </label>
          <p className="muted join-hint">{t('proj.folderHint')}</p>
          {err && <p className="pop-error" role="alert" data-testid="folder-error">{t(errorKey(err))}</p>}
        </div>
        <footer className="env-dialog-foot">
          <button type="button" className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button type="submit" className="btn primary" data-testid="folder-submit" disabled={busy || !path}>{act}</button>
        </footer>
      </form>
    </dialog>
  )
}
