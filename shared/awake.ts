// Keep-awake ("Não dormir") state: what is wanted versus what the operating system really holds.
export type AwakeMode = 'work' | 'always' | 'off'
export const AWAKE_MODES: readonly AwakeMode[] = ['work', 'always', 'off']

export const isAwakeMode = (x: unknown): x is AwakeMode => typeof x === 'string' && (AWAKE_MODES as readonly string[]).includes(x)

/** Whether the computer should be kept awake right now. */
export const wantsAwake = (mode: AwakeMode, busy: boolean, quitting: boolean): boolean =>
  !quitting && (mode === 'always' || (mode === 'work' && busy))

/** `wanted` and not `active`: the system refused. `screen`: the hold keeps the screen on too. */
export type AwakeState = { mode: AwakeMode; wanted: boolean; active: boolean; screen: boolean }

/** Electron's powerSaveBlocker. */
export type Blocker<K extends string = string> = { start(kind: K): number; stop(id: number): unknown; isStarted(id: number): boolean }

/** One hold on the computer. `active` asks the system's own record, never just what we wanted. */
export function createAwake<K extends string>(blocker: Blocker<K>, kind: K) {
  let id: number | null = null
  const drop = () => {
    const old = id
    id = null
    if (old !== null && blocker.isStarted(old)) blocker.stop(old)
  }
  const held = () => id !== null && blocker.isStarted(id)
  return {
    /** renew: asked again even when held, after a sleep that may have dropped it. */
    want(on: boolean, renew = false) {
      if (on && !renew && held()) return
      drop()
      if (!on) return
      try {
        id = blocker.start(kind)
      } catch {
        // refused: `active` says so, and the next change tries again
      }
    },
    get active() {
      return held()
    },
  }
}
