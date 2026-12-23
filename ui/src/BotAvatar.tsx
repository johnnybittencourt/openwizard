// Bot character: the clay characters of openwizard.site (avatarArt), static. The leader of a channel wears the hat.
import { useMemo } from 'react'
import { avatar, COLORS, EXPR, SHAPES } from './avatarArt.js'

export type BotExpr = 'neutro' | 'pensando' | 'curioso' | 'focado' | 'feliz' | 'surpreso' | 'preocupado' | 'sonolento' | 'calma'
export type BotColor = { readonly id: string; readonly h: number; readonly s: number; readonly l: number }

export const BOT_SHAPES: readonly string[] = SHAPES
export const BOT_COLORS: readonly BotColor[] = COLORS

const EXPR_SET = new Set<string>(Object.keys(EXPR))
export function isBotExpr(value: unknown): value is BotExpr {
  return typeof value === 'string' && EXPR_SET.has(value)
}
export const BOT_EXPRS: readonly BotExpr[] = Object.keys(EXPR).filter(isBotExpr)

export type BotPersona = {
  template: string
  avatar: {
    shape: number
    color: number
  }
  expr: BotExpr
  role?: string
  description?: string
  skills: string[]
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const n = Math.round(value)
  return n >= min && n <= max ? n : fallback
}

export function parsePersona(s: string | null | undefined): BotPersona | null {
  if (!s) return null
  try {
    const raw: unknown = JSON.parse(s)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const obj = raw as Record<string, unknown>
    const template = typeof obj.template === 'string' ? obj.template : ''
    const av = typeof obj.avatar === 'object' && obj.avatar !== null && !Array.isArray(obj.avatar)
      ? (obj.avatar as Record<string, unknown>)
      : null
    const shape = clampInt(av?.shape, 1, BOT_SHAPES.length, 1)
    const color = clampInt(av?.color, 1, COLORS.length, 1)
    const expr: BotExpr = isBotExpr(obj.expr) ? obj.expr : 'feliz'
    const role = typeof obj.role === 'string' ? obj.role.trim().slice(0, 80) : ''
    const description = typeof obj.description === 'string' ? obj.description.trim().slice(0, 400) : ''
    const skills = Array.isArray(obj.skills)
      ? obj.skills.filter((item): item is string => typeof item === 'string').slice(0, 12)
      : []
    return {
      template,
      avatar: { shape, color },
      expr,
      ...(role ? { role } : {}),
      ...(description ? { description } : {}),
      skills,
    }
  } catch {
    return null
  }
}

export function parseChannel(s: string | null | undefined): { name?: string; members?: string[]; of?: string; worker_of?: string; task?: string; side?: string } | null {
  if (!s) return null
  try {
    const raw: unknown = JSON.parse(s)
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const obj = raw as Record<string, unknown>
    const out: { name?: string; members?: string[]; of?: string; worker_of?: string; task?: string; side?: string } = {}
    if (typeof obj.name === 'string') out.name = obj.name
    if (Array.isArray(obj.members)) out.members = obj.members.filter((item): item is string => typeof item === 'string')
    if (typeof obj.of === 'string') out.of = obj.of
    if (typeof obj.worker_of === 'string') out.worker_of = obj.worker_of
    if (typeof obj.task === 'string') out.task = obj.task
    if (typeof obj.side === 'string') out.side = obj.side
    if (out.name === undefined && out.members === undefined && out.of === undefined && out.worker_of === undefined && out.task === undefined && out.side === undefined) return null
    return out
  } catch {
    return null
  }
}

export function BotAvatar({ shape, color, size = 24, expr = 'feliz', hat = false, label }: { shape: number; color: number; size?: number; expr?: BotExpr; hat?: boolean; label?: string }) {
  const html = useMemo(() => avatar({
    size, expr, hat, deco: !label, label,
    shape: BOT_SHAPES[clampInt(shape, 1, BOT_SHAPES.length, 1) - 1],
    color: clampInt(color, 1, COLORS.length, 1) - 1,
  }), [shape, color, size, expr, hat, label])
  return <span className="bot-avatar" data-hat={hat || undefined} dangerouslySetInnerHTML={{ __html: html }} />
}
