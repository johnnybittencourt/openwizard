const running = new Set<string>()
/** Runs `run` unless the same `what` is still going or started within a double click (500 ms): then nothing happens. For every
 *  button that makes something new. A `busy` flag is not enough: it is gone the moment the first answer comes back. */
export async function once<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
  if (running.has(what)) return undefined
  running.add(what)
  const at = Date.now()
  try {
    return await run()
  } finally {
    setTimeout(() => running.delete(what), Math.max(0, at + 500 - Date.now()))
  }
}

const ASK_AGAIN = [300, 1_200, 2_500]
/** When to ask again for a command nobody answered. Only what makes something or sends a message: a choice (access, model, on/off)
 *  sent again seconds later would undo a newer one, and the person sees it did not take. */
export const waitsFor = (type: string): readonly number[] => (/\.(create|send|resend|fork|side)$/.test(type) ? ASK_AGAIN : [])

/** Asks until something answers. A dropped connection says nothing: the request may have arrived and only its answer was lost, so
 *  `ask` must be the very same request every time (the engine answers a command id it knows with the first receipt, and does
 *  nothing). null: still no answer after `waits`. */
export async function untilAnswered<T>(ask: () => Promise<T>, waits: readonly number[]): Promise<T | null> {
  for (let i = 0; ; i++) {
    try {
      return await ask()
    } catch {
      if (i === waits.length) return null
      await new Promise((ok) => setTimeout(ok, waits[i]))
    }
  }
}
