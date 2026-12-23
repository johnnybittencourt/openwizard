import { useEffect, useId, useRef, useState, type MouseEvent } from 'react'
import { ZoomImage } from './FilePreview.js'
import { useT } from './i18n.js'
import { DownloadIcon, XIcon } from './icons.js'
import './image-dialog.css'

export function ImageDialog({ thumb, load, name, onClose, onDownload }: { thumb: string; load(): Promise<string | null>; name: string; onClose(): void; onDownload?(): void }) {
  const t = useT()
  const titleId = useId()
  const ref = useRef<HTMLDialogElement>(null)
  const [src, setSrc] = useState(thumb)
  useEffect(() => {
    let live = true
    void load().then((full) => { if (live && full) setSrc(full) })
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const d = ref.current!
    if (!d.open) d.showModal()
    return () => {
      live = false
      if (d.open) d.close()
      if (prev?.isConnected) prev.focus()
    }
  }, [])
  const outside = (e: MouseEvent<HTMLDialogElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
  }
  return (
    <dialog
      ref={ref}
      className="img-dialog"
      data-testid="image-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => (e.preventDefault(), onClose())}
      onClose={(e) => !e.currentTarget.open && onClose()}
      onClick={(e) => e.target === e.currentTarget && outside(e) && onClose()}
    >
      <header className="img-dialog-head">
        <h2 id={titleId} className="img-dialog-name" title={name}>{name}</h2>
        {onDownload && (
          <button type="button" className="icon-btn" data-testid="image-dialog-download" aria-label={t('common.download')} title={t('common.download')} onClick={onDownload}>
            <DownloadIcon size={16} />
          </button>
        )}
        <button type="button" className="icon-btn" aria-label={t('common.close')} title={t('common.close')} onClick={onClose}>
          <XIcon size={16} />
        </button>
      </header>
      <ZoomImage key={src} src={src} alt={name} />
    </dialog>
  )
}
