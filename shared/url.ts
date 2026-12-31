// Address bar input to a URL (the panel browser).
/** "localhost:5173", "example.com" and full URLs become a URL; anything else is left for the user to fix. */
export function toUrl(raw: string): string | null {
  const s = raw.trim()
  if (!s) return null
  if (/^https?:\/\//i.test(s)) return s
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(s)) return `http://${s}`
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s)) return `https://${s}`
  return null
}

/** A link another program asks the person to open: a whole http(s) address, as the browser will read it (a look-alike name shows its
 *  real letters), without a user or password that would disguise the site. null: not one to open. */
export function webLink(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 4_000 || !URL.canParse(raw)) return null
  const u = new URL(raw)
  return /^https?:$/.test(u.protocol) && !u.username && !u.password && u.href.length <= 4_000 ? u.href : null
}
