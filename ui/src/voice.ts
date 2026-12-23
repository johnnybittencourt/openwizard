// Read-aloud with the system voices.
import { useSyncExternalStore } from 'react'
import { locate, locateChunk, nodeAt, spokenWord } from '../../shared/chat/readMark.js'
import { speakable } from '../../shared/chat/speakable.js'
import { format, type Lang } from '../../shared/i18n/index.js'
import { getReadSpeed, setReadSpeed, type ReadSpeed } from './prefs.js'
import { onSend, onSwitch, onTurnStart, toast } from './store.js'

type Hooks = { synth(): SpeechSynthesis | null; Utterance(): typeof SpeechSynthesisUtterance | null }
type W = { __openwizardVoice?: Partial<Hooks> }
const w = () => window as unknown as W

/** Looked up at call time; a test prelude swaps them through window.__openwizardVoice. */
export const voiceHooks: Hooks = {
  synth: () => (w().__openwizardVoice?.synth ?? (() => window.speechSynthesis ?? null))(),
  Utterance: () => (w().__openwizardVoice?.Utterance ?? (() => window.SpeechSynthesisUtterance ?? null))(),
}

export const isMac = () => window.desktop?.platform === 'darwin' || /Mac/.test(navigator.platform)
const appLang = (): Lang => (document.documentElement.lang === 'en' ? 'en' : 'pt-BR')

// --- read aloud -------------------------------------------------------------------------------

export type Reading = { convId: string; messageId: string; agentName: string; color: number; paused?: boolean }
type ReadJob = {
  chunks: string[]
  index: number
  voice: SpeechSynthesisVoice
  lang: Lang
  synth: SpeechSynthesis
  U: typeof SpeechSynthesisUtterance
  findKey?: string
  /** Source offset in the rendered message where each started chunk was found (resume restarts its chunk there). */
  at: number[]
  cursor: number
  text?: { nodes: Text[]; starts: number[]; full: string }
}
let reading: Reading | null = null
let readJob: ReadJob | null = null
let readGen = 0
const readers = new Set<() => void>()
const setReading = (r: Reading | null) => ((reading = r), readers.forEach((f) => f()))

const MARK = 'ow-reading'
const unmark = () => {
  try {
    CSS.highlights?.delete(MARK)
  } catch {}
}
/** Paints [a, b) of the message text with the reading marker (Custom Highlight API: no DOM mutation). */
function mark(job: ReadJob, span: [number, number] | null): void {
  const tx = job.text
  if (!span || !tx || typeof Highlight === 'undefined' || !tx.nodes[0]?.isConnected) return
  const r = new Range()
  const end = (i: number): [Text, number] => {
    const j = nodeAt(tx.starts, i)
    return [tx.nodes[j]!, Math.min(i - tx.starts[j]!, tx.nodes[j]!.length)]
  }
  r.setStart(...end(span[0]))
  r.setEnd(...end(span[1]))
  CSS.highlights.set(MARK, new Highlight(r))
}
/** The message's rendered text, re-read per chunk (a re-render replaces the nodes). */
function grab(job: ReadJob): void {
  const nodes: Text[] = []
  for (const el of job.findKey ? document.querySelectorAll(`[data-find="${CSS.escape(job.findKey)}"]`) : []) {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let n = w.nextNode(); n; n = w.nextNode()) nodes.push(n as Text)
  }
  const starts: number[] = []
  let full = ''
  for (const t of nodes) starts.push(full.length), (full += t.data)
  job.text = nodes.length ? { nodes, starts, full } : undefined
}

function speakFrom(job: ReadJob, startIdx: number, gen: number, rate: ReadSpeed): void {
  const rest = job.chunks.slice(startIdx)
  if (!rest.length) {
    if (gen === readGen) {
      readJob = null
      unmark()
      setReading(null)
    }
    return
  }
  job.cursor = job.at[startIdx] ?? job.cursor
  rest.forEach((c, offset) => {
    const idx = startIdx + offset
    const u = Object.assign(new job.U(c), { voice: job.voice, lang: job.lang, rate })
    u.onstart = () => {
      if (gen !== readGen || readJob !== job) return
      job.index = idx
      grab(job)
      const span = job.text && locateChunk(job.text.full, c, job.cursor, job.lang)
      if (span) job.at[idx] = job.cursor = span[0]
      mark(job, span ?? null) // sentence first; word boundaries (when the voice sends them) narrow it
    }
    u.onboundary = (e) => {
      if (gen !== readGen || readJob !== job || e.name !== 'word' || !job.text) return
      const span = locate(job.text.full, spokenWord(c, e.charIndex), job.cursor, job.lang)
      if (span) (job.cursor = span[0]), mark(job, span)
    }
    if (offset === rest.length - 1) {
      u.onend = u.onerror = () => {
        if (gen === readGen) {
          readJob = null
          unmark()
          setReading(null)
        }
      }
    }
    job.synth.speak(u)
  })
}

export function stopReading(): void {
  readGen++
  readJob = null
  try {
    voiceHooks.synth()?.cancel()
  } catch {} // no speech engine: nothing is playing
  unmark()
  if (reading) setReading(null)
}

/** Pause = cancel and keep the chunk; resume restarts that chunk (speechSynthesis.pause() is unreliable in Chromium). */
export function togglePauseReading(): void {
  if (!reading || !readJob) return
  const job = readJob
  const g = ++readGen
  if (reading.paused) {
    setReading({ ...reading, paused: false })
    return speakFrom(job, job.index, g, getReadSpeed())
  }
  try {
    job.synth.cancel()
  } catch {}
  setReading({ ...reading, paused: true })
}

/** Updates the read-aloud speed preference and applies it live if currently reading. */
export function changeReadSpeed(speed: ReadSpeed): void {
  setReadSpeed(speed)
  if (!reading || !readJob || reading.paused) return
  const job = readJob
  const g = ++readGen
  try {
    job.synth.cancel()
  } catch {}
  speakFrom(job, job.index, g, speed)
}

const waitVoices = (s: SpeechSynthesis): Promise<SpeechSynthesisVoice[]> =>
  s.getVoices().length
    ? Promise.resolve(s.getVoices())
    : new Promise((res) => {
        const done = () => (clearTimeout(t), s.removeEventListener?.('voiceschanged', done), res(s.getVoices()))
        const t = setTimeout(done, 2_000)
        s.addEventListener?.('voiceschanged', done)
      })

/** Same language as the app, local and "Natural" voices first; else any voice of the language family. */
function pickVoice(list: SpeechSynthesisVoice[], lang: Lang): SpeechSynthesisVoice | null {
  const l = (v: SpeechSynthesisVoice) => v.lang.replace('_', '-').toLowerCase()
  const exact = list.filter((v) => l(v) === lang.toLowerCase())
  const pool = exact.length ? exact : list.filter((v) => l(v).startsWith(lang.slice(0, 2)))
  const score = (v: SpeechSynthesisVoice) => (v.localService ? 1 : 0) + (/natural/i.test(v.name) ? 2 : 0)
  return pool.sort((a, b) => score(b) - score(a))[0] ?? null
}

/** Reads an agent reply in sentence chunks; another reading, a send, a turn start or a switch stops it. */
export function readAloud(p: { text: string; agentName: string; color: number; convId: string; messageId?: string; findKey?: string }): void {
  stopReading()
  const g = readGen
  const lang = appLang()
  const synth = voiceHooks.synth()
  const U = voiceHooks.Utterance()
  const noVoice = () => toast({ text: format(lang, isMac() ? 'voice.noLangVoiceMac' : 'voice.noLangVoice') })
  if (!synth || !U) return noVoice()
  setReading({ convId: p.convId, messageId: p.messageId ?? '', agentName: p.agentName, color: p.color })
  void waitVoices(synth).then((list) => {
    if (g !== readGen) return
    const voice = pickVoice(list, lang)
    const chunks = voice ? speakable(p.text, lang) : []
    if (!voice) noVoice()
    if (!voice || !chunks.length) return setReading(null)
    const job: ReadJob = { chunks, index: 0, voice, lang, synth, U, findKey: p.findKey, at: [], cursor: 0 }
    readJob = job
    speakFrom(job, 0, g, getReadSpeed())
  })
}

export function useReading(): Reading | null {
  return useSyncExternalStore((f) => (readers.add(f), () => void readers.delete(f)), () => reading)
}

onSend(stopReading)
onSwitch(stopReading)
onTurnStart((convId?: string) => void ((!convId || reading?.convId === convId) && stopReading()))
