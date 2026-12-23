// An agent: a circle in its fixed colour with its initial, plus an optional status dot that carries the label.
export type AgentStatus = 'working' | 'waiting' | 'failed' | 'resting'

export function Avatar(p: { name: string; color: number; size: number; status?: AgentStatus | null; label?: string }) {
  const initial = [...new Intl.Segmenter().segment(p.name.trim() || '?')][0]?.segment.toUpperCase()
  return (
    <span className="avatar" style={{ width: p.size, height: p.size, fontSize: p.size * 0.45, background: `var(--agent-${p.color})` }}>
      <span aria-hidden="true">{initial}</span>
      {p.status && <span className="avatar-dot" data-status={p.status} role="img" aria-label={p.label} style={{ width: Math.max(8, Math.round(p.size * 0.25)), height: Math.max(8, Math.round(p.size * 0.25)) }} />}
    </span>
  )
}
