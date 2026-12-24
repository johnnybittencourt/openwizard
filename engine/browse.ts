// The agent's eyes on a web page (our MCP tool look_at_page). Like the panel's browser, it is Electron's own Chromium:
// the desktop shell opens a hidden window and answers over IPC (desktop/look.cjs). No separate browser is ever started;
// without the desktop app (a server or browser-only run) the tool says so.
type Look = { url: string; title: string; text: string; screenshot: string; errors: string[] }
/** redirect: the page left the approved site for this address, which was not opened. */
type Seen = Look | { redirect: string }

let seq = 0
const asked = new Map<number, (r: Look & { error?: string; redirect?: string }) => void>()
process.on('message', (m: { t?: string; id?: number } & Look & { error?: string; redirect?: string }) => {
  if (m?.t === 'look' && typeof m.id === 'number') asked.get(m.id)?.(m), asked.delete(m.id)
})

/** Opens url in the shell's hidden window, waits for load plus a short settle, and returns what is on the page. It never leaves `site`. */
export function lookAt(url: string, site: string, outDir: string, settleMs = 800): Promise<Seen> {
  if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error('only http(s) pages'))
  if (!process.send) return Promise.reject(new Error('looking at pages needs the OpenWizard desktop app'))
  return new Promise((ok, no) => {
    const id = ++seq
    const t = setTimeout(() => (asked.delete(id), no(new Error('the page did not answer in time'))), 30_000)
    asked.set(id, (r) => (clearTimeout(t), r.error ? no(new Error(r.error)) : r.redirect ? ok({ redirect: r.redirect }) : ok({ url: r.url, title: r.title, text: r.text, screenshot: r.screenshot, errors: r.errors })))
    process.send!({ t: 'look', id, url, site, outDir, settleMs })
  })
}
