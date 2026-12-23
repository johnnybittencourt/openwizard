// Keep-awake ("Não dormir") state: what is wanted versus what the operating system really holds.
export type AwakeMode = 'work' | 'always' | 'off'
export const AWAKE_MODES: readonly AwakeMode[] = ['work', 'always', 'off']

export const isAwakeMode = (x: unknown): x is AwakeMode => typeof x === 'string' && (AWAKE_MODES as readonly string[]).includes(x)

/** Whether the computer should be kept awake right now. */
export const wantsAwake = (mode: AwakeMode, busy: boolean, quitting: boolean): boolean =>
  !quitting && (mode === 'always' || (mode === 'work' && busy))

/** Starts an OS keep-awake request; calls report(true) once the OS confirmed it, report(false) when it was lost. Returns its release. */
export type AwakeHolder = (report: (held: boolean) => void) => () => void

/** Tracks one hold: `active` is true only after the holder reported the OS request held, never just because it was asked for. */
export function createAwake(holder: AwakeHolder, onChange: (active: boolean) => void) {
  let wanting = false
  let held = false
  let gen = 0
  let release: (() => void) | null = null
  const set = (v: boolean) => {
    if (held === v) return
    held = v
    onChange(v)
  }
  return {
    want(on: boolean) {
      if (on === wanting) return
      wanting = on
      const mine = ++gen // reports from an earlier hold are ignored
      if (on) {
        try {
          release = holder((ok) => {
            if (mine === gen) set(ok)
          })
        } catch {
          release = null
          set(false)
        }
      } else {
        const r = release
        release = null
        set(false)
        r?.()
      }
    },
    get wanted() {
      return wanting
    },
    get active() {
      return held
    },
  }
}
