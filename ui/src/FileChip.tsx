// One file as a chip: type badge, name, size; upload progress, error and "gone" states; an optional right-click menu.
import { useEffect, useState, type MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import type { Key } from '../../shared/i18n/index.js'
import { useT } from './i18n.js'
import { XIcon } from './icons.js'
import { usePrefs } from './prefs.js'

export type FileKind = 'doc' | 'sheet' | 'data' | 'pdf' | 'media' | 'code' | 'other'
const KINDS: [FileKind, RegExp][] = [['doc', /^(md|txt|log|rtf|docx?|odt)$/], ['sheet', /^(csv|tsv|xlsx?|ods)$/],
  ['data', /^(json|jsonl|ya?ml|toml|xml)$/], ['pdf', /^pdf$/], ['media', /^(png|jpe?g|gif|webp|svg|mp3|wav|ogg|mp4|mov|webm)$/],
  ['code', /^(tsx?|jsx?|mjs|cjs|py|rb|go|rs|java|kt|cs|c|cpp|h|php|swift|sh|ps1|bat|sql|html?|css|scss|vue)$/]]
export const ext = (name: string) => (/\.([^.\\/]+)$/.exec(name)?.[1] ?? '').toLowerCase()
export const fileKind = (name: string): FileKind => KINDS.find(([, r]) => r.test(ext(name)))?.[0] ?? 'other'

const UNITS = ['B', 'KB', 'MB', 'GB']
export function size(n: number, lang: string): string {
  let u = 0
  while (n >= 1024 && u < UNITS.length - 1) (n /= 1024), u++
  return `${new Intl.NumberFormat(lang, { maximumFractionDigits: n < 10 && u ? 1 : 0 }).format(n)} ${UNITS[u]}`
}

export type ChipAction = { key: string; label: Key; run(): void }

export function FileChip(p: { file: { name: string; size?: number; id?: string }; onRemove?(): void; progress?: number; error?: string
  missing?: boolean; removed?: boolean; onClick?(): void; title?: string; menu?: readonly ChipAction[] }) {
  const t = useT()
  const { lang } = usePrefs()
  const e = ext(p.file.name)
  const uploading = p.progress !== undefined
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => {
    if (!at) return
    const off = () => setAt(null)
    const onKey = (k: KeyboardEvent) => k.key === 'Escape' && (k.preventDefault(), off())
    addEventListener('pointerdown', off)
    addEventListener('blur', off)
    addEventListener('resize', off)
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('pointerdown', off)
      removeEventListener('blur', off)
      removeEventListener('resize', off)
      removeEventListener('keydown', onKey)
    }
  }, [at])
  // Right click, or the menu key / Shift+F10 (no pointer position: under the chip).
  const openMenu = p.menu?.length ? (ev: MouseEvent<HTMLElement>) => {
    ev.preventDefault()
    const r = ev.currentTarget.getBoundingClientRect()
    setAt(ev.clientX || ev.clientY ? { x: ev.clientX, y: ev.clientY } : { x: r.left, y: r.bottom })
  } : undefined
  const body = (
    <>
      {e && <span className={`chip-badge kind-${fileKind(p.file.name)}`}>{e.slice(0, 4)}</span>}
      <span className="chip-name">{p.file.name}</span>
      {p.removed && <span className="chip-removed-tag">{t('card.removed')}</span>}
      {p.file.size !== undefined && <span className="chip-size">{size(p.file.size, lang)}</span>}
    </>
  )
  return (
    <span className={`chip${p.error ? ' chip-error' : ''}${p.missing ? ' chip-missing' : ''}${p.removed ? ' chip-removed' : ''}`} data-testid="chip"
      data-removed={p.removed ? 'true' : undefined}
      title={p.error ?? (p.missing ? t('card.missing') : p.title ?? p.file.name)} onContextMenu={openMenu}>
      {p.onClick && !p.missing ? <button type="button" className="chip-main" onClick={p.onClick}>{body}</button> : <span className="chip-main">{body}</span>}
      {at && p.menu && createPortal(
        <div className="panel-ctx menu" role="menu" data-testid="chip-menu" style={{ left: Math.min(at.x, innerWidth - 180), top: Math.min(at.y, innerHeight - 100) }}
          onPointerDown={(ev) => ev.stopPropagation()}>
          {p.menu.map((m) => (
            <button key={m.key} type="button" role="menuitem" className="menu-item" data-testid={`chip-menu-${m.key}`} autoFocus={m === p.menu![0]}
              onClick={() => (setAt(null), m.run())}>
              <span className="menu-label">{t(m.label)}</span>
            </button>
          ))}
        </div>,
        document.body,
      )}
      {p.missing && <span className="card-sr">{t('card.missing')}</span>}
      {p.error && <span className="card-sr" role="alert">{p.error}</span>}
      {p.onRemove && (
        <button type="button" className="chip-x" onClick={p.onRemove} aria-label={uploading ? t('card.cancelUpload') : t('card.remove', { name: p.file.name })}>
          <XIcon size={14} />
        </button>
      )}
      {uploading && <span className="chip-bar" style={{ width: `${Math.max(0, Math.min(1, p.progress!)) * 100}%` }} />}
    </span>
  )
}
