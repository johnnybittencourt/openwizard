// Context Map: breaks down what fills the conversation context window (system/instructions, history, files, tools, free).
import type { MessageView, ToolView, TurnSummaryView } from '../views.js'

export type ContextCategoryKey = 'instructions' | 'messages' | 'files' | 'tools' | 'free'

export type ContextBreakdown = Partial<Record<ContextCategoryKey, number>>

export type ContextMapRow = {
  key: ContextCategoryKey
  tokens: number
  pct: number
  isFree: boolean
}

export type ContextMapResult = {
  used: number
  total: number
  estimated: boolean
  rows: ContextMapRow[]
}

export type ContextMapInput = {
  used: number
  total: number
  rawBreakdown?: ContextBreakdown | null
  instructionsText?: string
  messages?: readonly MessageView[]
  turns?: readonly TurnSummaryView[]
  tools?: readonly ToolView[]
}

const FILE_VERBS = new Set(['read', 'edit', 'create'])
const BASE_SYSTEM_TOKENS = 1200
const BASE_TOOL_SCHEMA_TOKENS = 900
const TOKENS_PER_FILE = 650
const TOKENS_PER_TOOL_CALL = 420
const IMAGE_ATTACHMENT_TOKENS = 1200
const MAX_ATTACHMENT_BYTES = 80_000

const ORDER: readonly ContextCategoryKey[] = ['instructions', 'messages', 'files', 'tools', 'free']

function isImageName(name: string, mime?: string): boolean {
  return (!!mime && mime.startsWith('image/')) || /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i.test(name)
}

function estimateWeights(input: ContextMapInput): Record<Exclude<ContextCategoryKey, 'free'>, number> {
  const msgs = input.messages ?? []
  const turns = input.turns ?? []
  const tools = input.tools ?? []

  // 1. System prompt + agent instructions
  const instructionsChars = input.instructionsText?.trim().length ?? 0
  const instructions = BASE_SYSTEM_TOKENS + Math.ceil(instructionsChars / 4)

  // 2. Conversation history (person + agent messages)
  let msgChars = 0
  let attachTokens = 0
  for (const m of msgs) {
    msgChars += m.text.length
    for (const a of m.attachments) {
      attachTokens += isImageName(a.name, a.mime)
        ? IMAGE_ATTACHMENT_TOKENS
        : Math.max(120, Math.ceil(Math.min(a.size, MAX_ATTACHMENT_BYTES) / 4))
    }
  }
  const messages = Math.max(msgs.length > 0 ? 120 : 0, Math.ceil(msgChars / 4))

  // 3. Files in context (attachments, changed files, file read/edit/create steps)
  const changed = new Set<string>()
  let fileSteps = 0
  let nonFileSteps = 0
  for (const t of turns) {
    for (const f of t.changedFiles) changed.add(f)
    for (const [verb, count] of Object.entries(t.counts)) {
      const n = count ?? 0
      if (FILE_VERBS.has(verb)) fileSteps += n
      else nonFileSteps += n
    }
  }
  // If live/loaded tools exist for a turn not yet counted in turns, fold them in without double counting.
  let loadedFileTools = 0
  let loadedOtherTools = 0
  for (const tl of tools) {
    if (FILE_VERBS.has(tl.verb)) loadedFileTools += 1
    else loadedOtherTools += 1
  }
  const totalFileSteps = Math.max(fileSteps, loadedFileTools)
  const totalOtherSteps = Math.max(nonFileSteps, loadedOtherTools)
  const files = attachTokens + Math.max(changed.size, totalFileSteps) * TOKENS_PER_FILE

  // 4. Tool schemas + tool call/output overhead
  const anyTools = totalFileSteps + totalOtherSteps > 0
  const toolsWeight = (anyTools ? BASE_TOOL_SCHEMA_TOKENS : 0) + totalOtherSteps * TOKENS_PER_TOOL_CALL + totalFileSteps * 140

  return { instructions, messages, files, tools: toolsWeight }
}

function distribute(used: number, weights: Record<Exclude<ContextCategoryKey, 'free'>, number>): Record<Exclude<ContextCategoryKey, 'free'>, number> {
  const keys = ['instructions', 'messages', 'files', 'tools'] as const
  if (used <= 0) return { instructions: 0, messages: 0, files: 0, tools: 0 }
  const sum = keys.reduce((acc, k) => acc + Math.max(0, weights[k]), 0)
  if (sum <= 0) return { instructions: 0, messages: used, files: 0, tools: 0 }

  // Largest-remainder rounding so allocated buckets always sum exactly to `used`.
  const exact = keys.map((k) => {
    const raw = (Math.max(0, weights[k]) / sum) * used
    const floor = Math.floor(raw)
    return { k, floor, rem: raw - floor }
  })
  let left = used - exact.reduce((acc, x) => acc + x.floor, 0)
  const byRem = [...exact].sort((a, b) => b.rem - a.rem)
  for (const item of byRem) {
    if (left <= 0) break
    item.floor += 1
    left -= 1
  }
  const out: Record<Exclude<ContextCategoryKey, 'free'>, number> = { instructions: 0, messages: 0, files: 0, tools: 0 }
  for (const item of exact) out[item.k] = item.floor
  return out
}

/** Computes a normalized context breakdown honoring engine-provided values when available, or estimating from existing conversation data. */
export function computeContextMap(input: ContextMapInput): ContextMapResult {
  const used = Math.max(0, Math.round(input.used))
  const total = Math.max(1, Math.round(input.total))
  const free = Math.max(0, total - used)

  const raw = input.rawBreakdown
  const hasRaw = !!raw && (
    raw.instructions !== undefined
    || raw.messages !== undefined
    || raw.files !== undefined
    || raw.tools !== undefined
  )

  const buckets: Record<ContextCategoryKey, number> = hasRaw
    ? {
        instructions: Math.max(0, Math.round(raw.instructions ?? 0)),
        messages: Math.max(0, Math.round(raw.messages ?? 0)),
        files: Math.max(0, Math.round(raw.files ?? 0)),
        tools: Math.max(0, Math.round(raw.tools ?? 0)),
        free: raw.free !== undefined ? Math.max(0, Math.round(raw.free)) : free,
      }
    : {
        ...distribute(used, estimateWeights(input)),
        free,
      }

  const rows: ContextMapRow[] = ORDER.map((key) => {
    const tokens = buckets[key]
    return {
      key,
      tokens,
      pct: Math.min(100, Math.round((100 * tokens) / total)),
      isFree: key === 'free',
    }
  })

  return { used, total, estimated: !hasRaw, rows }
}
