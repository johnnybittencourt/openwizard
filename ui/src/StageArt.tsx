// Environment identification: the channel's artwork behind the sidebar header (and the send button), or a small pill.
// Setting environmentIdentificationMode; the channel comes from the engine's version (shared/stage.ts).
import { useId } from 'react'
import { stagePill, stageLabel, stageVariant, type StageMode, type StageVariant } from '../../shared/stage.js'
import { useSetting } from './settingsStore.js'
import { useEngineState } from './store.js'
import './stage.css'

export function useStage(): { variant: StageVariant | null; pill: 'Dev' | 'Nightly' | null } {
  const version = useEngineState()?.engine.version
  const mode = useSetting('environmentIdentificationMode') as StageMode
  const label = stageLabel(version, import.meta.env.DEV)
  return { variant: stageVariant(label, mode), pill: mode === 'pill' ? stagePill(label) : null }
}

const STARS = [[14, 10, 0.6], [38, 22, 0.4], [58, 8, 0.5], [84, 16, 0.4], [104, 7, 0.6], [126, 20, 0.4], [148, 11, 0.5], [170, 24, 0.4], [192, 9, 0.6],
  [214, 18, 0.4], [236, 8, 0.5], [258, 20, 0.45], [278, 11, 0.55], [26, 34, 0.4], [118, 34, 0.4], [202, 32, 0.4], [268, 34, 0.4]] as const

/** The artwork, drawn once per 288 x 96 tile and repeated across the width; `compact` is the send button's crop. */
export function StageArt({ variant, compact = false }: { variant: StageVariant; compact?: boolean }) {
  const id = useId().replaceAll(':', '')
  return (
    <svg data-stage-art={variant} className="stage-svg" fill="none" preserveAspectRatio="xMinYMin slice" viewBox={`${compact ? 96 : 0} 0 8192 96`} xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      {variant === 'nightly' ? (
        <>
          <defs>
            <linearGradient id={`${id}s`} x1="24" y1="0" x2="264" y2="96" gradientUnits="userSpaceOnUse" spreadMethod="reflect">
              <stop style={{ stopColor: 'var(--stage-night-bottom)' }} />
              <stop offset="0.5" style={{ stopColor: 'var(--stage-night-mid)' }} />
              <stop offset="1" style={{ stopColor: 'var(--stage-night-top)' }} />
            </linearGradient>
            <radialGradient id={`${id}g`} cx="0" cy="0" r="1" gradientTransform="translate(216 18) rotate(137) scale(120 84)" gradientUnits="userSpaceOnUse">
              <stop style={{ stopColor: 'var(--stage-night-glow-highlight)' }} stopOpacity="0.4" />
              <stop offset="0.5" style={{ stopColor: 'var(--stage-night-glow-secondary)' }} stopOpacity="0.16" />
              <stop offset="1" style={{ stopColor: 'var(--stage-night-bottom)' }} stopOpacity="0" />
            </radialGradient>
            <linearGradient id={`${id}c`} x1="0" y1="60" x2="288" y2="96" gradientUnits="userSpaceOnUse">
              <stop style={{ stopColor: 'var(--stage-night-highlight)' }} stopOpacity="0.5" />
              <stop offset="0.52" style={{ stopColor: 'var(--stage-night-secondary)' }} stopOpacity="0.62" />
              <stop offset="1" style={{ stopColor: 'var(--stage-night-tertiary)' }} stopOpacity="0.5" />
            </linearGradient>
            <filter id={`${id}f`} x="-24" y="-24" width="336" height="144" filterUnits="userSpaceOnUse"><feGaussianBlur stdDeviation="4" /></filter>
            <pattern id={`${id}t`} width="288" height="96" patternUnits="userSpaceOnUse">
              <g style={{ fill: 'var(--stage-night-line)' }}>{STARS.map(([cx, cy, r]) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r={r} fillOpacity={0.4 + r / 2} />)}</g>
              <g style={{ stroke: 'var(--stage-night-sparkle)' }} strokeLinecap="round" strokeOpacity="0.7" strokeWidth="0.6">
                {[[70, 28], [160, 36], [246, 26]].map(([x, y]) => <path key={`${x}`} d={`M${x! - 1.5} ${y}H${x! + 1.5}M${x} ${y! - 1.5}V${y! + 1.5}`} />)}
              </g>
              <g filter={`url(#${id}f)`}>
                <path d="M-12 88C-12 74 0 63 14 63C18 50 30 41 44 41C58 41 70 49 74 62C79 57 86 54 94 54C110 54 123 66 124 82C132 83 138 88 141 96H-12V88Z" fill={`url(#${id}c)`} />
                <path d="M150 96C151 84 161 75 173 75C176 64 186 57 198 57C210 57 220 64 223 75C231 75 238 80 241 87C250 87 257 91 260 96H150Z" fill={`url(#${id}c)`} fillOpacity="0.8" />
              </g>
            </pattern>
          </defs>
          <rect width="100%" height="96" fill={`url(#${id}s)`} />
          <rect width="100%" height="96" fill={`url(#${id}t)`} />
          <pattern id={`${id}w`} width="640" height="96" patternUnits="userSpaceOnUse"><rect width="640" height="96" fill={`url(#${id}g)`} /></pattern>
          <rect width="100%" height="96" fill={`url(#${id}w)`} />
        </>
      ) : (
        <>
          <defs>
            <linearGradient id={`${id}p`} x1="60" y1="0" x2="220" y2="96" gradientUnits="userSpaceOnUse" spreadMethod="reflect">
              <stop style={{ stopColor: 'var(--stage-art-bottom)' }} />
              <stop offset="0.5" style={{ stopColor: 'var(--stage-art-mid)' }} />
              <stop offset="1" style={{ stopColor: 'var(--stage-art-top)' }} />
            </linearGradient>
            <radialGradient id={`${id}g`} cx="0" cy="0" r="1" gradientTransform="translate(216 14) rotate(137) scale(120 84)" gradientUnits="userSpaceOnUse">
              <stop style={{ stopColor: 'var(--stage-art-highlight)' }} stopOpacity="0.4" />
              <stop offset="0.52" style={{ stopColor: 'var(--stage-art-secondary)' }} stopOpacity="0.16" />
              <stop offset="1" style={{ stopColor: 'var(--stage-art-bottom)' }} stopOpacity="0" />
            </radialGradient>
            <pattern id={`${id}n`} width="8" height="8" patternUnits="userSpaceOnUse"><path d="M8 0H0V8" style={{ stroke: 'var(--stage-art-grid-line)' }} strokeOpacity="0.14" strokeWidth="0.5" /></pattern>
            <pattern id={`${id}m`} width="32" height="32" patternUnits="userSpaceOnUse"><path d="M32 0H0V32" style={{ stroke: 'var(--stage-art-grid-line)' }} strokeOpacity="0.26" strokeWidth="0.6" /></pattern>
            <pattern id={`${id}r`} width="32" height="6" patternUnits="userSpaceOnUse"><path d="M4 0V2.5M12 0V2.5M20 0V4M28 0V2.5" style={{ stroke: 'var(--stage-art-line)' }} strokeOpacity="0.5" strokeWidth="0.5" /></pattern>
            <pattern id={`${id}w`} width="768" height="96" patternUnits="userSpaceOnUse"><rect width="768" height="96" fill={`url(#${id}g)`} /></pattern>
            <pattern id={`${id}a`} width="768" height="96" patternUnits="userSpaceOnUse">
              <g style={{ stroke: 'var(--stage-art-line)' }} strokeLinecap="round" strokeOpacity="0.6" strokeWidth="0.7">
                <path d="M180 64H264" strokeDasharray="5 4" /><path d="M180 61V67M264 61V67" />
                <path d="M348 30H428" strokeDasharray="3.5 5" strokeOpacity="0.5" /><path d="M590 70H724" strokeDasharray="7 4" strokeOpacity="0.55" />
                <path d="M34 60L38 64M38 60L34 64M228 26H234M231 23V29M143 51H149M146 48V54M316 16L322 22M322 16L316 22" strokeOpacity="0.55" strokeWidth="0.6" />
              </g>
              <g style={{ stroke: 'var(--stage-art-line)' }} strokeOpacity="0.35" strokeWidth="0.6"><circle cx="196" cy="38" r="13" strokeDasharray="3.5 4" /><circle cx="414" cy="64" r="10" strokeDasharray="2.5 3.5" /><circle cx="648" cy="32" r="15" strokeDasharray="4 5" /></g>
            </pattern>
          </defs>
          <rect width="100%" height="96" fill={`url(#${id}p)`} />
          <rect width="100%" height="96" fill={`url(#${id}w)`} />
          <rect width="100%" height="96" fill={`url(#${id}n)`} />
          <rect width="100%" height="96" fill={`url(#${id}m)`} />
          <rect width="100%" height="6" fill={`url(#${id}r)`} />
          <rect width="100%" height="96" fill={`url(#${id}a)`} />
        </>
      )}
    </svg>
  )
}

/** Behind the sidebar header; the header's own text turns light over it. */
export function StageBackdrop({ variant }: { variant: StageVariant }) {
  return <div className="stage-backdrop" data-testid="stage-backdrop" aria-hidden="true"><StageArt variant={variant} /></div>
}
