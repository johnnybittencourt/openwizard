// Composer drafts and failed/unconfirmed sends, kept in browser storage (injected, so tests run in node).
// A memory map is the source of truth for this page; storage is written 300 ms after a change or on flush().
import * as texts from '../i18n/e3/changes.js'
import { guestMessage, guestName } from '../guestMessage.js'
import { attachLimit, MAX, type AttachmentView, type MessageView } from '../views.js'
import { withComments } from './diff.js'

/** A line comment from Mudanças, sent as context before the text (≤ MAX.comments per draft). Lines are 1-based, from ≤ to. */
export type DraftComment = { id: string; path: string; from: number; to: number; text: string; snippet?: string[] /* the commented lines */
  turnId?: string /* the diff scope it came from, to open Mudanças there */ }
export type Draft = { text: string; attachments: AttachmentView[]; convId?: string /* client-made id of a new draft */
  comments?: DraftComment[]; mentions?: string[] /* bot ids picked from the @ list */; plan?: boolean /* undefined = the conversation's default */; where?: 'project' | 'worktree' /* new drafts only */
  agentId?: string /* the AI picked for a new chat; it lasts as long as there is something to send */
  base?: string /* the branch a new worktree starts from; undefined = the project's current one */; fromOrigin?: boolean /* start it from the remote (undefined = the setting) */
  editing?: { deliveryId: string; before: string /* the field's text before Editar, put back after */; original?: string /* the row's text when the edit began */ } }
export type KV = { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void; readonly length?: number; key?(i: number): string | null }
type Timers = { setTimeout(fn: () => void, ms: number): unknown; clearTimeout(id: unknown): void }

export const PENDING_TTL = 12 * 3600_000 // "Tentar de novo" only this long after the first try
export const newDraftKey = (projectId: string | null) => `new:${projectId ?? 'none'}`
/** Nothing to send (the sidebar's draft mark). */
const isEmpty = (d: Draft | null) => !d || (!d.text.trim() && !d.attachments.length && !d.comments?.length)
/** Nothing worth keeping: the plan/"onde roda" choice and an open queue edit also survive a reload. */
const isBlank = (d: Draft | null) => isEmpty(d) && d?.plan === undefined && !d?.where && !d?.base && d?.fromOrigin === undefined && !d?.editing

/** The draft with one more line comment (same file and lines replace the old one); null when it already has MAX.comments. */
export function addComment(d: Draft, c: DraftComment): Draft | null {
  const rest = (d.comments ?? []).filter((x) => !sameLines(x, c))
  return rest.length >= MAX.comments ? null : { ...d, comments: [...rest, c] }
}

/** Splits a batch of files: files over their limit (30 MB image, 500 MB other) are refused (`big`) and never block the others. No count or total limit. */
export function splitBig<F extends { name: string; size: number; type?: string }>(files: F[]): { take: F[]; big: F[] } {
  const over = (f: F) => f.size > attachLimit(f.name, f.type)
  return { take: files.filter((f) => !over(f)), big: files.filter(over) }
}

const PASTE_FILE_BYTES = 32 * 1024
const utf8 = (s: string) => new TextEncoder().encode(s).length

/** A big paste becomes an attached file; `plain` (Ctrl+Shift+V) keeps it in the box as long as the message still fits. */
export const pasteAsFile = (pasted: string, typed: string, plain: boolean): boolean =>
  utf8(pasted) + utf8(typed) > MAX.textBytes || (!plain && utf8(pasted) >= PASTE_FILE_BYTES)

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const sameLines = (a: DraftComment, b: DraftComment) => a.path === b.path && a.from === b.from && a.to === b.to

/** A sent text read back into the person's text and the line comments withComments wrote before it (either language).
 *  Comments come back only when rebuilding them gives the very same text; otherwise it all stays text. */
export function fromSent(sent: string): { text: string; comments: DraftComment[] } {
  for (const [lang, x] of [['pt-BR', texts.pt], ['en', texts.en]] as const) {
    const [a = '', b = '', c = ''] = x['diff.commentFor'].split(/\{path\}|\{lines\}/).map(esc)
    const head = new RegExp(`^${a}(.+)${b}L(\\d+)(?:–L(\\d+))?${c}$`)
    const lines = sent.split('\n')
    const comments: DraftComment[] = []
    let i = 0
    for (let m: RegExpExecArray | null; i < lines.length && (m = head.exec(lines[i]!)); i++ /* the blank line after the block */) {
      const snippet: string[] = []
      while (lines[++i]?.startsWith('> ')) snippet.push(lines[i]!.slice(2))
      const note: string[] = []
      for (; i < lines.length && lines[i] !== ''; i++) note.push(lines[i]!)
      comments.push({ id: crypto.randomUUID(), path: m[1]!, from: +m[2]!, to: +(m[3] ?? m[2]!), text: note.join('\n'), ...(snippet.length ? { snippet } : {}) })
    }
    const text = lines.slice(i).join('\n')
    if (comments.length && withComments(text, comments, lang) === sent) return { text, comments }
  }
  return { text: sent, comments: [] }
}

/** A sent message back into a draft (Editar, Editar a partir daqui, ↑), before what the draft had; its comments as chips.
 *  ponytail: a clash with a chip already there (same lines) or too many chips keeps the whole message as text. */
export function refill(d: Draft, sent: string): Draft {
  const had = d.comments ?? []
  const back = fromSent(sent)
  const { text, comments } = back.comments.some((c) => had.some((x) => sameLines(x, c))) || back.comments.length + had.length > MAX.comments
    ? { text: sent, comments: [] } : back
  return { ...d, text: [text, d.text].filter((x) => x.trim()).join('\n\n'), ...(comments.length ? { comments: [...comments, ...had] } : {}) }
}

/** The last message this person wrote here (`me`: a guest's name, null for the owner), as they wrote it. Another chat's work,
 *  a task's result, a summary request and somebody else's message are also stored as 'person': none of them is theirs. */
export function lastTyped(messages: readonly MessageView[], me: string | null): string | undefined {
  for (const m of messages.toReversed()) {
    if (m.author !== 'person' || m.kind !== 'text' || m.meta.memo || /^\[Do chat ".*"\]\n/.test(m.text)) continue
    const g = guestMessage(m.text)
    if (me === null ? !g : g?.name === guestName(me)) return g?.text ?? m.text
  }
}

/** A new chat's draft with `text` after what the person had already typed (attachments and choices stay). */
export function withText(d: Draft | null, text: string): Draft {
  const had = d?.text ?? ''
  return { attachments: [], convId: crypto.randomUUID(), ...d, text: had.includes(text) ? had : [had, text].filter((x) => x.trim()).join('\n\n') }
}

export function createDrafts(kv: () => KV | null | undefined, timers: Timers = globalThis as unknown as Timers) {
  const mem = new Map<string, Draft | null>()
  const dirty = new Map<string, unknown>() // key -> timer
  const subs = new Set<() => void>()
  const store = (fn: (s: KV) => void) => {
    try {
      const s = kv()
      if (s) fn(s)
    } catch {
      // ponytail: storage blocked or full; the memory map keeps the draft for this page
    }
  }
  const write = (key: string) => {
    timers.clearTimeout(dirty.get(key))
    dirty.delete(key)
    const d = mem.get(key) ?? null
    store((s) => (isBlank(d) ? s.removeItem(`openwizard.draft.${key}`) : s.setItem(`openwizard.draft.${key}`, JSON.stringify(d))))
  }
  const emit = () => subs.forEach((f) => f())
  const get = (key: string): Draft | null => {
    if (!mem.has(key)) {
      let d: Draft | null = null
      store((s) => {
        const raw = s.getItem(`openwizard.draft.${key}`)
        if (raw) d = JSON.parse(raw) as Draft
      })
      mem.set(key, d)
    }
    return mem.get(key) ?? null
  }
  const set = (key: string, d: Draft, persist = true): void => {
    mem.set(key, d)
    timers.clearTimeout(dirty.get(key))
    if (persist) dirty.set(key, timers.setTimeout(() => write(key), 300))
    else dirty.delete(key)
    emit()
  }
  return {
    get,
    /** persist = false: change this page only (a send in flight keeps the stored draft until the receipt). */
    set,
    /** The new draft goes to another project with the person. Text already waiting there comes first; then the files stay
     *  behind, because they were uploaded for the old draft's id. */
    move(from: string, to: string): void {
      const a = get(from)
      if (!a || from === to || (isEmpty(a) && !a.convId /* a file may still be on its way to it */)) return
      const b = get(to)
      if (!b || isEmpty(b)) {
        set(to, { ...a, where: undefined, base: undefined, fromOrigin: undefined })
        set(from, { text: '', attachments: [] })
        return
      }
      set(to, { ...b, text: [b.text, a.text].filter((x) => x.trim()).join('\n\n'), mentions: [...new Set([...(b.mentions ?? []), ...(a.mentions ?? [])])] })
      set(from, { ...a, text: '' })
    },
    /** A finished upload joins the draft it was made for (`id`: the chat, or the new draft's id), wherever that draft is by now. */
    attach(id: string, file: AttachmentView, isNew: boolean): void {
      const key = isNew ? [...mem].find(([, d]) => d?.convId === id)?.[0] : id
      if (key === undefined) return
      const d = get(key) ?? { text: '', attachments: [] }
      set(key, { ...d, attachments: [...d.attachments, file] })
    },
    flush(): void {
      for (const key of [...dirty.keys()]) write(key)
    },
    remove(key: string): void {
      mem.set(key, null)
      write(key)
      emit()
    },
    has(key: string): boolean {
      return !isEmpty(get(key))
    },
    subscribe(fn: () => void): () => void {
      subs.add(fn)
      return () => subs.delete(fn)
    },
  }
}

export function createPendingStore(kv: () => KV | null | undefined, now: () => number = Date.now) {
  return {
    /** Every chat with something kept. */
    ids(): string[] {
      try {
        const s = kv()
        return Array.from({ length: s?.length ?? 0 }, (_, i) => s?.key?.(i) ?? '').filter((k) => k.startsWith('openwizard.pending.')).map((k) => k.slice(19))
      } catch {
        return []
      }
    },
    load<T extends { at: number }>(convId: string): (T & { expired: boolean })[] {
      try {
        const list = JSON.parse(kv()?.getItem(`openwizard.pending.${convId}`) ?? '[]') as T[]
        return list.map((p) => ({ ...p, expired: now() - p.at > PENDING_TTL }))
      } catch {
        return []
      }
    },
    save(convId: string, list: readonly { at: number }[]): void {
      try {
        const s = kv()
        if (list.length) s?.setItem(`openwizard.pending.${convId}`, JSON.stringify(list))
        else s?.removeItem(`openwizard.pending.${convId}`)
      } catch {
        // storage blocked: the pending items live until this page closes
      }
    },
  }
}

const local = () => (globalThis as { localStorage?: KV }).localStorage
export const drafts = createDrafts(local)
export const pendingStore = createPendingStore(local)
