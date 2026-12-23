// Quiet reminder after a turn that changed files when the project log (log_entry) was not updated. Pure.
import type { ToolView, TurnState, TurnSummaryView } from '../views.js'

const ACTIVE = new Set<TurnState>(['starting', 'running', 'stopping'])

export type LogNudgeTool = Pick<ToolView, 'name' | 'kind' | 'verb' | 'state' | 'startedAt'>
export type LogNudgeTurn = Pick<TurnSummaryView, 'id' | 'state' | 'startedAt' | 'changedFiles' | 'cp'> & {
  readonly tools?: readonly LogNudgeTool[]
}

/** Matches log_entry with or without an MCP server prefix (e.g. mcp__openwizard__log_entry). */
export const isLogEntryTool = (name: string): boolean => name.toLowerCase().endsWith('log_entry')

const isEditTool = (t: Pick<ToolView, 'kind' | 'verb' | 'state'>): boolean =>
  t.state === 'ok' && (t.verb === 'edit' || t.verb === 'create' || t.kind === 'file_change')

const turnChangedFiles = (t: LogNudgeTurn): boolean =>
  t.changedFiles.length > 0 ||
  (t.cp?.state === 'ok' && t.cp.files > 0) ||
  (t.tools?.some(isEditTool) ?? false)

/**
 * Whether the last finished turn should show the project-log reminder:
 * hidden while any turn runs; true when the last turn completed, changed files,
 * and no ok log_entry tool ran after those changes.
 */
export function needsLogNudge(turns: readonly LogNudgeTurn[]): boolean {
  if (!turns.length) return false
  if (turns.some((t) => ACTIVE.has(t.state))) return false
  const ordered = [...turns].sort((a, b) => a.startedAt - b.startedAt)
  const last = ordered.at(-1)
  if (!last || last.state !== 'completed') return false
  if (!turnChangedFiles(last)) return false
  const sortedTools = [...(last.tools ?? [])].sort((a, b) => a.startedAt - b.startedAt)
  let lastLog = -1
  let lastEdit = -1
  for (let i = 0; i < sortedTools.length; i++) {
    const tool = sortedTools[i]!
    if (tool.state === 'ok' && isLogEntryTool(tool.name)) lastLog = i
    if (isEditTool(tool)) lastEdit = i
  }
  if (lastLog === -1) return true
  return lastEdit > lastLog
}
