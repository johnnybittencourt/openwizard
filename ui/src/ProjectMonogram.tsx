// Project monogram tile: two-letter uppercase monogram in a theme-safe tinted square (or a custom icon from Settings).
import type { CSSProperties } from 'react'

export type ProjectMetaMap = Record<string, { icon: string; actions: string }>

export function parseProjectMeta(raw: unknown): ProjectMetaMap {
  const o = typeof raw === 'object' && raw ? (raw as Record<string, unknown>) : {}
  return Object.fromEntries(
    Object.entries(o).flatMap(([id, v]) => {
      const m = typeof v === 'object' && v ? (v as Record<string, unknown>) : {}
      return [[id, { icon: typeof m.icon === 'string' ? m.icon.slice(0, 8) : '', actions: typeof m.actions === 'string' ? m.actions.slice(0, 4_000) : '' }]]
    }),
  )
}

/** Deterministic two-letter monogram and agent color slot (1..8) derived from the project name. */
export function deriveProjectIdentity(name: string): { monogram: string; colorSlot: number } {
  const clean = name.normalize('NFKC').trim()
  const words = clean.match(/[\p{L}\p{N}]+/gu) ?? []
  const firstWord = words[0]
  let monogram = 'PR'
  if (firstWord) {
    const glyphs = Array.from(firstWord)
    const first = glyphs[0] ?? 'P'
    const second =
      glyphs.slice(1).find((g) => /\p{N}/u.test(g))
      ?? (words.length > 1 ? Array.from(words.at(-1) ?? '')[0] : glyphs.at(-1))
      ?? first
    monogram = Array.from(`${first}${second}`.toUpperCase()).slice(0, 2).join('')
  }
  const seed = clean.toLocaleLowerCase('en-US') || 'project'
  let hash = 0
  for (const ch of seed) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) % 8
  return { monogram, colorSlot: (hash % 8) + 1 }
}

export function ProjectMonogram({
  name,
  customIcon,
  size = 16,
}: {
  name: string
  customIcon?: string
  size?: number
}) {
  const { monogram, colorSlot } = deriveProjectIdentity(name)
  const custom = customIcon?.trim()
  const style = {
    '--mono-color': `var(--agent-${colorSlot})`,
    width: size,
    height: size,
  } as CSSProperties

  if (custom) {
    return (
      <span className="proj-mono proj-mono-custom" style={style} aria-hidden="true">
        {custom}
      </span>
    )
  }

  return (
    <span className="proj-mono" style={style} aria-hidden="true">
      <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true">
        <text
          x="8"
          y="10.8"
          textAnchor="middle"
          fill="currentColor"
          fontSize="8"
          fontWeight="700"
          textLength={monogram.length === 1 ? 6 : 11.5}
          lengthAdjust="spacingAndGlyphs"
        >
          {monogram}
        </text>
      </svg>
    </span>
  )
}
