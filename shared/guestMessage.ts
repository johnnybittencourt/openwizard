// How a guest's message is written for the agent, and read back for the screens. Imports nothing: views.ts uses it.

/** A name as the header writes it: it never forms the header's own words. */
export const guestName = (name: string): string => name.replace(/[(),:]/g, ' ').replace(/\s+/g, ' ').trim() || 'guest'

/** What the agent receives: it names the guest so it never takes their words for the owner's (and a guest cannot start a /command). */
export function guestMessageText(lang: string, name: string, text: string, approved: boolean): string {
  name = guestName(name)
  const head = lang === 'en'
    ? (approved ? `Message from guest ${name}, sent by the owner:` : `Message from guest ${name}:`)
    : (approved ? `Mensagem de ${name} (convidado), enviada pelo dono:` : `Mensagem de ${name} (convidado):`)
  return `${head}\n\n${text}`
}

/** The same text read back, for the screens: who the guest is and only what they wrote; null when no guest wrote it. */
export function guestMessage(raw: string): { name: string; approved: boolean; text: string } | null {
  const m = /^(?:Mensagem de (.+) \(convidado\)(, enviada pelo dono)?|Message from guest (.+?)(, sent by the owner)?):\n\n/.exec(raw)
  return m && { name: (m[1] ?? m[3])!, approved: !!(m[2] ?? m[4]), text: raw.slice(m[0].length) }
}
