// Client-side SnapShots coordinator: syncs settings with the desktop shell, plays capture sound/flash,
// and delivers captured screenshots to the focused conversation's Composer.
import { useSyncExternalStore } from 'react'
import type { SnapShotCapture, SnapShotSound, SnapShotState } from '../../shared/snapshots.js'
import { getClientSetting } from './settingsStore.js'

type Receiver = {
  id: string
  isFocused(): boolean
  accept(capture: SnapShotCapture): void
}

const receivers = new Set<Receiver>()
const pending: SnapShotCapture[] = []
let desktopState: SnapShotState | null = null
const stateSubs = new Set<() => void>()

const emitState = () => {
  for (const fn of stateSubs) fn()
}

function setDesktopState(next: SnapShotState | null): void {
  desktopState = next
  emitState()
}

export function useSnapShotDesktopState(): SnapShotState | null {
  return useSyncExternalStore(
    (fn) => {
      stateSubs.add(fn)
      return () => {
        stateSubs.delete(fn)
      }
    },
    () => desktopState,
  )
}

/** Converts a base64 data URL (from Electron desktopCapturer) into a File ready for Composer upload. */
export function dataUrlToFile(dataUrl: string, name: string, mimeType: string): File {
  const comma = dataUrl.indexOf(',')
  const base64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new File([bytes], name, { type: mimeType || 'image/png' })
}

/** Synthesized capture feedback sounds (no external audio assets; silent when audio is blocked). */
export function playSnapShotSound(sound: SnapShotSound): void {
  if (sound === 'off') return
  try {
    const ctx = new AudioContext()
    const now = ctx.currentTime
    if (sound === 'soft-pop') {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(320, now)
      osc.frequency.exponentialRampToValueAtTime(620, now + 0.085)
      gain.gain.setValueAtTime(0.0001, now)
      gain.gain.linearRampToValueAtTime(0.08, now + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.11)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.12)
      osc.onended = () => {
        void ctx.close()
      }
      return
    }
    // camera-shutter: two brief high-pitched mechanical clicks
    for (const offset of [0, 0.042]) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(offset === 0 ? 1400 : 1050, now + offset)
      osc.frequency.exponentialRampToValueAtTime(280, now + offset + 0.025)
      gain.gain.setValueAtTime(0.09, now + offset)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 0.03)
      osc.connect(gain).connect(ctx.destination)
      osc.start(now + offset)
      osc.stop(now + offset + 0.032)
      if (offset > 0) {
        osc.onended = () => {
          void ctx.close()
        }
      }
    }
  } catch {
    // audio blocked or unavailable
  }
}

/** One-shot subtle flash cue around the viewport (skipped when reduced motion is active). */
export function triggerSnapShotFlash(): void {
  if (typeof document === 'undefined') return
  if (document.documentElement.dataset.motion === 'reduce') return
  if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const el = document.createElement('div')
  el.className = 'snapshot-flash'
  el.setAttribute('aria-hidden', 'true')
  document.body.appendChild(el)
  requestAnimationFrame(() => {
    el.dataset.fade = '1'
  })
  window.setTimeout(() => {
    el.remove()
  }, 240)
}

function pickReceiver(): Receiver | null {
  let fallback: Receiver | null = null
  for (const r of receivers) {
    if (r.isFocused()) return r
    fallback ??= r
  }
  return fallback
}

function drainPending(): void {
  if (!pending.length) return
  const target = pickReceiver()
  if (!target) return
  const items = pending.splice(0, pending.length)
  for (const item of items) target.accept(item)
}

/** Registers a mounted Composer as a target for captured SnapShots. Returns an unsubscribe function. */
export function registerSnapShotReceiver(receiver: Receiver): () => void {
  receivers.add(receiver)
  drainPending()
  return () => {
    receivers.delete(receiver)
  }
}

function handleCaptured(capture: SnapShotCapture): void {
  if (!capture || typeof capture.dataUrl !== 'string') return
  const sound = String(getClientSetting('snapShotSound')) as SnapShotSound
  if (sound === 'soft-pop' || sound === 'camera-shutter') playSnapShotSound(sound)
  if (getClientSetting('snapShotFlash') === true) triggerSnapShotFlash()
  const target = pickReceiver()
  if (target) {
    target.accept(capture)
    return
  }
  pending.push(capture)
  if (location.hash.startsWith('#/configuracoes') || !location.hash || location.hash === '#/') {
    location.hash = '#/'
  } else {
    location.hash = '#/'
  }
}

/** Syncs the saved SnapShots client settings to the Electron desktop shell. */
export async function syncSnapShotDesktopConfig(): Promise<SnapShotState | null> {
  const api = window.desktop?.snapshot
  if (!api) return null
  try {
    const state = await api.configure({
      enabled: getClientSetting('snapShotEnabled') === true,
      shortcut: String(getClientSetting('snapShotShortcut')),
      includeAccessibility: getClientSetting('snapShotIncludeAccessibility') === true,
    })
    setDesktopState(state)
    return state
  } catch {
    return null
  }
}

/** Triggers a capture right away through the desktop IPC. */
export async function triggerDesktopSnapShot(): Promise<{ ok: boolean; error?: string }> {
  const api = window.desktop?.snapshot
  if (!api) return { ok: false, error: 'desktop_only' }
  try {
    return await api.capture()
  } catch {
    return { ok: false, error: 'capture_failed' }
  }
}

/** Reads the current SnapShots state from the desktop shell without modifying config. */
export async function refreshSnapShotDesktopState(): Promise<SnapShotState | null> {
  const api = window.desktop?.snapshot
  if (!api) return null
  try {
    const state = await api.state()
    setDesktopState(state)
    return state
  } catch {
    return null
  }
}

/** Initializes the desktop SnapShots bridge once on app mount. Returns cleanup. */
export function initSnapShots(): () => void {
  const api = window.desktop?.snapshot
  if (!api) return () => {}
  const offCaptured = api.onCaptured((capture) => handleCaptured(capture))
  const offState = api.onState((state) => setDesktopState(state))
  if (getClientSetting('snapShotEnabled') === true) void syncSnapShotDesktopConfig()
  return () => {
    offCaptured()
    offState()
  }
}
