// Configurações → SnapShots (desktop only): global shortcut, sound, flash and accessibility metadata.
import { useEffect, useState } from 'react'
import { chordFromEvent, chordParts, isModifierKey, resolveChords } from '../../shared/keybindings.js'
import { isValidSnapShotChord, type SnapShotSound } from '../../shared/snapshots.js'
import type { Key } from '../../shared/i18n/index.js'
import { PlayIcon } from './icons.js'
import { useT } from './i18n.js'
import { SelectMenu } from './SelectMenu.js'
import { Switch } from './Settings.js'
import { Sections } from './SettingsPages.js'
import { setSetting, useExtra, useSetting } from './settingsStore.js'
import { playSnapShotSound, refreshSnapShotDesktopState, triggerDesktopSnapShot, useSnapShotDesktopState } from './snapshots.js'
import { isMac } from './voice.js'

function SnapShotEnabledControl() {
  const t = useT()
  const enabled = useSetting('snapShotEnabled') === true
  const state = useSnapShotDesktopState()
  const [busy, setBusy] = useState(false)
  const [captureErr, setCaptureErr] = useState<string | null>(null)

  const statusTone = !enabled
    ? null
    : captureErr
      ? 'warn'
      : state?.error
        ? 'warn'
        : state?.registered
          ? 'ok'
          : null

  const statusText = !enabled
    ? null
    : captureErr
      ? captureErr
      : state?.error === 'shortcut_taken'
        ? t('sp.snap.taken')
        : state?.error === 'invalid_shortcut'
          ? t('sp.snap.invalid')
          : state?.error === 'permission_denied'
            ? t('sp.snap.permission')
            : state?.registered
              ? t('sp.snap.ready')
              : null

  const captureNow = async () => {
    if (busy) return
    setBusy(true)
    setCaptureErr(null)
    const r = await triggerDesktopSnapShot()
    if (!r.ok) {
      setCaptureErr(r.error === 'permission_denied' ? t('sp.snap.permission') : t('sp.snap.failed'))
    }
    setBusy(false)
  }

  return (
    <span className="snap-enable-ctl">
      {statusText && statusTone && (
        <span className="snap-status-pill" data-tone={statusTone} data-testid="snapshot-status" role="status">
          {statusText}
        </span>
      )}
      {enabled && (
        <button
          type="button"
          className="btn"
          data-testid="snapshot-capture-now"
          disabled={busy}
          onClick={() => void captureNow()}
        >
          {busy ? t('sp.snap.capturing') : t('sp.snap.captureNow')}
        </button>
      )}
      <Switch
        testid="set-snapShotEnabled"
        label={t('sp.snapShotEnabled.t')}
        on={enabled}
        disabled={!window.desktop?.snapshot}
        onChange={(v) => {
          setCaptureErr(null)
          void setSetting('snapShotEnabled', v)
        }}
      />
    </span>
  )
}

function SnapShotShortcutControl() {
  const t = useT()
  const value = String(useSetting('snapShotShortcut'))
  const chords = useExtra('keys', resolveChords)
  const state = useSnapShotDesktopState()
  const [rec, setRec] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const mac = isMac()

  useEffect(() => {
    if (!rec) return
    const on = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRec(false)
        setMsg(null)
        return
      }
      if (isModifierKey(e.key)) return
      const chord = chordFromEvent(e)
      if (!chord || !isValidSnapShotChord(chord)) {
        setMsg(t('sp.snap.invalid'))
        return
      }
      const conflict = Object.entries(chords).find(([, c]) => c === chord)?.[0]
      if (conflict) {
        setMsg(t('sp.keys.taken', { name: t(`sp.key.${conflict}` as Key) }))
        return
      }
      void setSetting('snapShotShortcut', chord)
      setRec(false)
      setMsg(null)
    }
    addEventListener('keydown', on, true)
    return () => {
      removeEventListener('keydown', on, true)
    }
  }, [rec, chords, t])

  const parts = chordParts(value, mac)
  const errText = msg ?? (state?.error === 'shortcut_taken' ? t('sp.snap.taken') : state?.error === 'invalid_shortcut' ? t('sp.snap.invalid') : null)

  return (
    <span className="snap-shortcut-ctl">
      {errText && <span className="pop-error snap-shortcut-err" role="alert">{errText}</span>}
      <button
        type="button"
        className={`btn set-chord${rec ? ' rec' : ''}`}
        data-testid="set-snapShotShortcut"
        aria-label={t('sp.snapShotShortcut.t')}
        onClick={() => {
          setRec((prev) => !prev)
          setMsg(null)
        }}
      >
        {rec ? (
          <span className="set-chord-rec">{t('sp.keys.press')}</span>
        ) : (
          <span className="set-kbd-group">
            {parts.map((part, i) => (
              <kbd key={`${part}-${i}`} className="set-kbd">{part}</kbd>
            ))}
          </span>
        )}
      </button>
    </span>
  )
}

function SnapShotSoundControl() {
  const t = useT()
  const value = String(useSetting('snapShotSound')) as SnapShotSound
  const opts = (['off', 'soft-pop', 'camera-shutter'] as const).map((o) => ({
    value: o,
    label: t(`sp.snapShotSound.o.${o}` as Key),
  }))
  return (
    <span className="snap-sound-ctl">
      {value !== 'off' && (
        <button
          type="button"
          className="icon-btn"
          data-testid="snapshot-play-sound"
          aria-label={t('sp.snap.playSound')}
          title={t('sp.snap.playSound')}
          onClick={() => playSnapShotSound(value)}
        >
          <PlayIcon size={14} />
        </button>
      )}
      <SelectMenu<SnapShotSound>
        testid="set-snapShotSound"
        label={t('sp.snapShotSound.t')}
        value={value}
        options={opts}
        align="right"
        width={220}
        onChange={(v) => void setSetting('snapShotSound', v)}
      />
    </span>
  )
}

export function SnapShotSettingsPage() {
  const t = useT()
  const enabled = useSetting('snapShotEnabled') === true
  useEffect(() => {
    void refreshSnapShotDesktopState()
  }, [])
  return (
    <div className="content" data-testid="set-snapshots">
      <h2 className="sr-only">{t('sp.page.snapshots')}</h2>
      <Sections
        page="snapshots"
        controls={{
          snapShotEnabled: <SnapShotEnabledControl />,
          snapShotShortcut: <SnapShotShortcutControl />,
          snapShotSound: <SnapShotSoundControl />,
        }}
      />
      {!enabled && <p className="muted snap-off-hint">{t('sp.snap.offHint')}</p>}
    </div>
  )
}
