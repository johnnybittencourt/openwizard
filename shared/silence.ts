/** Notices a connection that died without a goodbye (sleep, Wi-Fi lost): `lost` runs once, after `n` checks in a row that heard
 *  nothing. Checks are counted, not time: a computer that slept, a busy page or a throttled background tab makes one check late,
 *  never several at once, so what was waiting to be read is read first. The default fits streams pinged every 15 s. */
export function onSilence(lost: () => void, every = 15_000, n = 4): { heard(): void; stop(): void } {
  let quiet = 0
  const t = setInterval(() => {
    if (++quiet < n) return
    clearInterval(t)
    lost()
  }, every)
  ;(t as { unref?(): void }).unref?.() // a browser's is a number
  return { heard: () => void (quiet = 0), stop: () => clearInterval(t) }
}
