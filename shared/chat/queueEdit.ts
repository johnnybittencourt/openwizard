/** What an open queued-message edit leaves in the composer when its row leaves the queue (it started, was cancelled
 *  elsewhere or its hold expired). Unchanged: the field just goes back to what it had ('clean'). Changed: the edit is
 *  kept as a new draft. Production drops a changed edit when the field had other text; we keep both, joined. */
export function queuedEditExit(e: { original: string; text: string; before: string }): { kind: 'clean' | 'kept'; text: string } {
  if (e.text.trim() === e.original.trim() || !e.text.trim()) return { kind: 'clean', text: e.before }
  return { kind: 'kept', text: [e.before, e.text].filter((x) => x.trim()).join('\n\n') }
}

/** An open question owns the composer for its answer: an edit begun then would happen out of sight. */
export const queuedEditBlocked = (asking: boolean): boolean => asking
