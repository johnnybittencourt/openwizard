// What the update pill shows of a release: the notes the updater hands over (GitHub's release body, as markdown or HTML)
// boiled down to a few plain lines, and where the full release lives. Pure.
export type ReleaseNotes = { items: string[]; omitted: number }

const MAX_ITEMS = 8
const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' }

/** Bullet lines (markdown "- x" / "* x", or HTML <li>) as plain text, at most 8; else the first lines of text. `omitted` counts the rest. */
export function parseReleaseNotes(raw: string | null | undefined): ReleaseNotes {
  if (!raw) return { items: [], omitted: 0 }
  const plain = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`]{1,3}/g, '').replace(/\s+/g, ' ').trim()
  const html = raw.match(/<li[^>]*>[\s\S]*?(?=<\/li>|<li[\s>]|$)/gi)?.map((m) => plain(m)) ?? []
  const bullets = html.length ? html : raw.split(/\r?\n/).filter((l) => /^\s*[-*+]\s+\S/.test(l)).map((l) => plain(l.replace(/^\s*[-*+]\s+/, '')))
  const all = (bullets.length ? bullets : raw.split(/\r?\n|<br\s*\/?>|<\/p>/i).map(plain).filter((l) => l && !/^#+\s/.test(l))).filter(Boolean)
  return { items: all.slice(0, MAX_ITEMS).map((s) => (s.length > 200 ? `${s.slice(0, 199)}…` : s)), omitted: Math.max(0, all.length - MAX_ITEMS) }
}

/** The release page of a version on GitHub. */
export const releaseUrl = (repo: { owner: string; repo: string }, version: string): string =>
  `https://github.com/${repo.owner}/${repo.repo}/releases/tag/v${version.replace(/^v/, '')}`

/** The updater's notes in any of its shapes (a string, or a list of { version, note }) as one string, cut to `max` characters. */
export function notesText(raw: unknown, max = 16_000): string {
  const text = typeof raw === 'string' ? raw
    : Array.isArray(raw) ? raw.map((n) => (n && typeof n === 'object' && typeof (n as { note?: unknown }).note === 'string' ? (n as { note: string }).note : '')).filter(Boolean).join('\n')
    : ''
  return text.slice(0, max)
}

export interface EmbeddedReleaseEntry {
  readonly en: string
  readonly 'pt-BR': string
  readonly releasedAt?: string
}

/**
 * Release notes embedded in the app so people updating from an older app (e.g. 1.0.19 -> 1.1.0)
 * still see "What's new" on first launch even when the previous updater did not save notes.
 */
export const EMBEDDED_RELEASE_NOTES: Readonly<Record<string, EmbeddedReleaseEntry>> = {
  '1.1.0': {
    en: [
      '### New',
      '- Bots with a name and a role that hand work to each other in the same chat, alone or as a team.',
      '- Second brain: notes, a connected graph and a board that your AIs read and keep up to date.',
      '- Scheduled routines, with steps you draw as a flow and approvals along the way.',
      '- Claude, Codex, Antigravity and OpenCode side by side, and switching AI in the middle of a chat.',
      '- A browser inside the app that the AI can use while you keep typing.',
      '### Improved',
      '- Your chats, projects and notes from 1.0 come along automatically.',
      '- A new look, your own themes, and a faster app.',
      '### Fixed',
      '- Reaching a plan limit no longer stops the chat: continue with another AI from where you were.',
    ].join('\n'),
    'pt-BR': [
      '### Novidades',
      '- Bots com nome e função que passam trabalho uns aos outros no mesmo chat, sozinhos ou em equipe.',
      '- Segundo cérebro: notas, um grafo ligado e um quadro que suas IAs leem e mantêm em dia.',
      '- Rotinas agendadas, com passos que você desenha em um fluxo e aprovações no caminho.',
      '- Claude, Codex, Antigravity e OpenCode lado a lado, e troca de IA no meio do chat.',
      '- Um navegador dentro do app que a IA usa enquanto você continua digitando.',
      '### Melhorias',
      '- Seus chats, projetos e notas da 1.0 vêm junto automaticamente.',
      '- Visual novo, temas seus e um app mais rápido.',
      '### Correções',
      '- Chegar ao limite do plano não para mais o chat: continue com outra IA de onde estava.',
    ].join('\n'),
  },
}

/** Looks up embedded release notes for a final version (e.g. "1.1.0"), localized to the app language. */
export function embeddedReleaseNotes(
  version: string,
  lang: 'en' | 'pt-BR',
): { version: string; notes: string; releasedAt?: string } | null {
  const clean = version.trim().replace(/^v/i, '')
  const entry = EMBEDDED_RELEASE_NOTES[clean]
  if (!entry) return null
  return {
    version: clean,
    notes: entry[lang],
    ...(entry.releasedAt ? { releasedAt: entry.releasedAt } : {}),
  }
}
