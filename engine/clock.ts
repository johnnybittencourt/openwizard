// Time and randomness go through a Clock so engine tests run with a fixed one.
export type Clock = { now(): number; random(): number }

export const systemClock: Clock = { now: () => Date.now(), random: () => Math.random() }

/** Deterministic clock for tests: time moves only by `advance`, random is a seeded mulberry32. */
export function fixedClock(start = Date.UTC(2026, 0, 1), seed = 1): Clock & { advance(ms: number): void } {
  let t = start
  let s = seed >>> 0
  return {
    now: () => t,
    advance: (ms) => void (t += ms),
    random: () => {
      s = (s + 0x6d2b79f5) >>> 0
      let r = Math.imul(s ^ (s >>> 15), 1 | s)
      r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
      return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    },
  }
}
