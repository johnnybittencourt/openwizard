// A side column that opens over the content at narrow widths (CSS decides when): open/close buttons, Escape and scrim.
import { useEffect, useState } from 'react'
import { useT } from './i18n.js'
import { PanelLeftIcon } from './icons.js'

/** onOpen: runs when the person opens it (the chat closes the panel then at <=1180 px). */
export function useSideOverlay(testId: string, onOpen?: () => void) {
  const t = useT()
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
    }
    addEventListener('keydown', onKey)
    return () => {
      removeEventListener('keydown', onKey)
    }
  }, [open])
  const button = (next: boolean, cls: string, id: string) => (
    <button className={`icon-btn ${cls}`} data-testid={id} type="button" aria-label={t(next ? 'side.open' : 'side.close')} title={t(next ? 'side.open' : 'side.close')} onClick={() => (setOpen(next), next && onOpen?.())}>
      <PanelLeftIcon size={16} />
    </button>
  )
  return {
    open,
    close: () => setOpen(false),
    show: () => (setOpen(true), onOpen?.()),
    openButton: button(true, 'side-toggle', `${testId}-toggle`),
    closeButton: button(false, 'side-close', `${testId}-close`),
    scrim: open && <div className="scrim" onClick={() => setOpen(false)} />,
  }
}

// --- resizable columns ------------------------------------------------------------------------------------
// A column's width is a CSS variable on <html>, per viewer (localStorage). Media rules that set the variable on the
// column itself (narrow windows) still win: an element's own declaration beats the inherited one.
const sizeKey = (v: string) => `openwizard.size.${v}`
export function restoreSizes(vars: string[]): void {
  for (const v of vars) {
    try {
      const px = Number(localStorage.getItem(sizeKey(v)))
      if (px > 0) document.documentElement.style.setProperty(v, `${px}px`)
    } catch { /* storage blocked: default widths */ }
  }
}
/** A thin drag handle on a column's edge. `grows`: which way the pointer widens it. Double click: back to the default. */
export function Resizer({ cssVar, grows, min, max, label }: { cssVar: string; grows: 'right' | 'left'; min: number; max: number | (() => number); label: string }) {
  const start = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const col = e.currentTarget.parentElement!
    const x0 = e.clientX, w0 = col.getBoundingClientRect().width
    const el = e.currentTarget
    const hi = typeof max === 'function' ? max() : max
    try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer */ }
    document.documentElement.dataset.resizing = ''
    let w = w0, done = false
    const move = (ev: PointerEvent) => {
      w = Math.round(Math.min(hi, Math.max(min, w0 + (grows === 'right' ? ev.clientX - x0 : x0 - ev.clientX))))
      document.documentElement.style.setProperty(cssVar, `${w}px`)
    }
    const end = (save: boolean) => {
      if (done) return
      done = true
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onCancel)
      el.removeEventListener('lostpointercapture', onCancel)
      delete document.documentElement.dataset.resizing
      if (save) try { localStorage.setItem(sizeKey(cssVar), String(w)) } catch { /* this page only */ }
    }
    const onUp = () => end(true)
    const onCancel = () => end(false)
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onCancel)
    el.addEventListener('lostpointercapture', onCancel)
  }
  const reset = () => {
    document.documentElement.style.removeProperty(cssVar)
    try { localStorage.removeItem(sizeKey(cssVar)) } catch { /* nothing saved */ }
  }
  return <div className="resizer" data-grows={grows} role="separator" aria-orientation="vertical" aria-label={label} title={label}
    onPointerDown={start} onDoubleClick={reset} />
}
