// On-demand animation frames: nothing runs while idle or hidden; a hidden request waits for visibility.

export interface FrameLoop {
  request(): void
  setVisible(visible: boolean): void
  cancel(): void
}

/** `step` draws one frame and returns true while it needs another (simulation still moving). */
export function createFrameLoop(step: () => boolean, raf: (cb: () => void) => number, caf: (id: number) => void): FrameLoop {
  let id = 0
  let visible = true
  let pending = false
  const run = () => {
    id = 0
    if (!visible) return void (pending = true)
    if (step()) request()
  }
  function request() {
    if (!visible) return void (pending = true)
    if (id === 0) id = raf(run)
  }
  return {
    request,
    setVisible(next) {
      visible = next
      if (!next && id !== 0) {
        caf(id)
        id = 0
        pending = true
      } else if (next && pending) {
        pending = false
        request()
      }
    },
    cancel() {
      if (id !== 0) caf(id)
      id = 0
      pending = false
    },
  }
}
