// What a connector (an MCP server) asks the person in the middle of a call: a plain yes or no, a few fields to fill in, or a link to
// open. Claude and Codex pass the same request on, each in its own envelope: here it becomes the app's card and, back, the MCP answer.
import { answerGap } from '../../shared/chat/question.js'
import { webLink } from '../../shared/url.js'
import { MAX, type AnswerView, type QuestionView } from '../model.js'
import { redact } from '../redact.js'

export type Decision = { allow: boolean; note?: string; answers?: AnswerView[]; cancelled?: true }
export type ElicitValue = string | number | boolean | string[]
export type ElicitAnswer = { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, ElicitValue> }
export type ElicitCard = { kind: 'approval' | 'question'; summary: string; detail: { tool: string; input: Record<string, unknown> }
  questions?: QuestionView[]; plain?: true /* a yes says it all: nothing to fill in, no link */; reply(d: Decision): ElicitAnswer }

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null)
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const MAX_MESSAGE = 4_000 // the card's detail keeps strings up to MAX.toolInput / 2 whole

const isPersistenceText = (s: string) => /(?:session|always|permanent|forever|persistent)/i.test(s)
const isOnceOption = (s: string) =>
  /^(?:once|accept|approve|allow)(?:[_\s-]*(?:once(?:[_\s-]*only)?|this[_\s-]*time))?$/i.test(s.trim()) && !isPersistenceText(s)

type Choice = { value: string; label: string }
/** The values a field offers: `enum` (with the older `enumNames`), or a list of `{const, title}`. null: it is not a choice. */
function choicesOf(f: Obj): Choice[] | null {
  const titled = Array.isArray(f.oneOf) ? f.oneOf : Array.isArray(f.anyOf) ? f.anyOf : null
  if (titled) return titled.flatMap((o) => { const c = obj(o); return typeof c?.const === 'string' ? [{ value: c.const, label: str(c.title) || c.const }] : [] })
  if (!Array.isArray(f.enum)) return null
  const names = Array.isArray(f.enumNames) ? f.enumNames : []
  return f.enum.flatMap((v, i) => (typeof v === 'string' ? [{ value: v, label: str(names[i]) || v }] : []))
}

/** The answer to a form that only asks for consent ("once" or not at all, "remember this" left off); null when it has a real field. */
export function consentContent(schema: unknown): Record<string, ElicitValue> | null {
  const props = obj(obj(schema)?.properties) ?? {}
  const content: Record<string, ElicitValue> = {}
  for (const [key, raw] of Object.entries(props)) {
    const f = obj(raw) ?? {}
    const once = choicesOf(f)?.find((c) => isOnceOption(c.value))
    if (once) content[key] = once.value
    else if (f.type === 'boolean' && (key.toLowerCase() === 'persist' || [key, str(f.title), str(f.description)].some(isPersistenceText))) content[key] = false
    else return null
  }
  const required = obj(schema)?.required
  return Array.isArray(required) && required.some((k) => typeof k === 'string' && !Object.hasOwn(content, k)) ? null : content
}

type Field = { key: string; q: QuestionView; read(a: AnswerView): ElicitValue }
/** One field as one question. null: a kind of field the card cannot show whole. */
function fieldOf(key: string, raw: unknown, i: number, first: string, header: string, required: boolean): Field | null {
  const f = obj(raw)
  if (!f) return null
  const multi = f.type === 'array'
  const items = multi ? obj(f.items) : f
  const listed = items && choicesOf(items)
  const bool = f.type === 'boolean'
  const number = f.type === 'number' || f.type === 'integer'
  if (!listed && !bool && !number && f.type !== 'string') return null
  if (listed && (!listed.length || listed.length > MAX.fieldOptions)) return null
  // A default is only pointed out: what goes to the connector is always what the person picked or wrote.
  const defaults = new Set([f.default].flat().filter((v) => v !== undefined && v !== null && v !== '').map(String))
  const given: Choice[] = bool ? [{ value: 'true', label: 'true' }, { value: 'false', label: 'false' }]
    : listed ?? [...defaults].filter((v) => v.length < MAX.questionLabel - 20).map((v) => ({ value: v, label: v }))
  const seen = new Set<string>()
  const labels = given.map((c, n) => {
    const short = clip(redact(c.label), MAX.questionLabel - 20) // as the card will carry it: the answer is matched by its label
    const label = seen.has(short) ? `${short} (${n + 1})` : short
    seen.add(label)
    return defaults.has(c.value) ? `${label} (Recommended)` : label
  })
  const text = [...new Set([first, str(f.title) || key, str(f.description)])].filter(Boolean).join('\n\n')
  const q: QuestionView = { id: String(i), header, text: clip(text, MAX.questionText), multi, options: labels.map((label) => ({ label })),
    field: bool ? 'boolean' : listed ? 'choice' : number ? (f.type as 'number' | 'integer') : 'text', ...(required && { required: true as const }) }
  const valueOf = (label: string) => given[labels.indexOf(label)]!.value
  return { key, q, read: (a) => {
    if (multi) return a.choices.map(valueOf)
    const v = a.text?.trim() ? a.text : valueOf(a.choices[0]!)
    return bool ? v === 'true' : number ? Number(v) : v
  } }
}

/** The card for a connector's request; null when the app cannot show all of it, so nobody is asked to agree to half a form. */
export function elicitCard(r: { server: unknown; message: unknown; title?: unknown; description?: unknown; mode?: unknown; url?: unknown; schema?: unknown }): ElicitCard | null {
  const server = clip(str(r.server) || 'MCP', MAX.questionLabel)
  const message = clip([...new Set([str(r.title), str(r.message), str(r.description)])].filter(Boolean).join('\n\n'), MAX_MESSAGE)
  const summary = clip(message || server, 400)
  const no = (d: Decision): ElicitAnswer | null => (d.cancelled ? { action: 'cancel' } : d.allow ? null : { action: 'decline' })
  if (r.mode === 'url') {
    const url = webLink(r.url)
    return url ? { kind: 'approval', summary, detail: { tool: 'connector_link', input: { serverName: server, message, url } }, reply: (d) => no(d) ?? { action: 'accept' } } : null
  }
  if (r.mode !== undefined && r.mode !== 'form') return null
  const consent = consentContent(r.schema)
  if (consent) return { kind: 'approval', plain: true, summary, detail: { tool: 'connector_ask', input: { serverName: server, message } },
    reply: (d) => no(d) ?? { action: 'accept', content: consent } }
  const schema = obj(r.schema)!
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const props = Object.entries(obj(schema.properties) ?? {})
  const fields = props.map(([key, raw], i) => fieldOf(key, raw, i, i ? '' : message, server, required.has(key)))
  if (!fields.length || fields.length > MAX.questions || fields.some((f) => !f) || [...required].some((k) => !props.some(([key]) => key === k))) return null
  return { kind: 'question', summary, questions: fields.map((f) => f!.q), detail: { tool: 'connector_ask', input: { serverName: server, message } },
    reply(d) {
      const by = new Map((d.answers ?? []).map((a) => [a.id, a]))
      const left = no(d) ?? (fields.some((f) => answerGap(f!.q, by.get(f!.q.id))) ? { action: 'decline' as const } : null)
      if (left) return left
      return { action: 'accept', content: Object.fromEntries(fields.flatMap((f) => {
        const a = by.get(f!.q.id)
        return a && (a.choices.length || a.text?.trim()) ? [[f!.key, f!.read(a)]] : []
      })) }
    } }
}
