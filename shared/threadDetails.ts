// Long-context compaction thresholds. Pure.
/** Where auto-compaction starts, as a share of the context window. */
export const AUTO_COMPACT_PCT = 80

const SAVE_AT = 200_000
const SAVE_AGAIN = 50_000
/** The "Guardar e resumir" banner: from 200k tokens or 60% of the window, whichever is smaller. Closed at `closedAt`
 *  tokens, it comes back once the context has grown by 50k. */
export const offerSummary = (tokens: number | null | undefined, window: number | null | undefined, closedAt?: number | null): boolean =>
  !!tokens && tokens >= Math.min(SAVE_AT, window ? window * 0.6 : SAVE_AT) && (!closedAt || tokens - closedAt >= SAVE_AGAIN)
