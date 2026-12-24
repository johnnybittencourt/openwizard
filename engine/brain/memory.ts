// Personal and per-bot memory: short facts the user (or an agent, through MCP) asked to remember, with author and
// date, per-owner caps, secret/instruction guards, and duplicate consolidation. Stored in <dataDir>/brain/memory.sqlite.
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { findSecrets } from './secrets.js'
import { announceChange, KnowledgeError, migrate } from './vault.js'
import { say } from '../say.js'

export const PERSONAL_MEMORY_CAP = 200
export const BOT_MEMORY_CAP = 100
export const DEFAULT_MEMORY_CAP = PERSONAL_MEMORY_CAP
/** The scope of what is learned in chats without a project (the same name the notes use). */
export const LOOSE = 'geral'
export const MAX_FACT_CHARS = 500
/** Character budget of the memory block injected into a session's first turn. */
export const TURN_CONTEXT_CHARS = 2000

export interface MemoryAuthor {
  readonly kind: 'user' | 'agent'
  readonly agentId?: string
  readonly conversationId?: string
}

export interface MemoryFact {
  readonly id: number
  readonly text: string
  readonly author: MemoryAuthor
  /** Whose memory: absent is personal memory (shared by every chat); present is that bot's own memory. */
  readonly agentId?: string
  /** The project an AI learned it in: only that project's chats see it. Absent is valid everywhere. */
  readonly projectId?: string
  readonly createdAt: number
  /** Essential facts are injected into a turn first. */
  readonly essential: boolean
  /** Set when updated or when consolidation merged near-duplicates into this fact. */
  readonly updatedAt?: number
  /** Near-duplicates merged into this fact. */
  readonly mergedFrom: number
}

const MIGRATIONS: string[] = [
  `CREATE TABLE facts (
    id INTEGER PRIMARY KEY,
    text TEXT NOT NULL,
    agent_id TEXT,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('user', 'agent')),
    author_agent_id TEXT,
    conversation_id TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX facts_agent ON facts(agent_id, id);`,
  `ALTER TABLE facts ADD COLUMN essential INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE facts ADD COLUMN updated_at INTEGER;
  ALTER TABLE facts ADD COLUMN merged_from INTEGER NOT NULL DEFAULT 0;`,
  // The text of every fact a merge removed, so a merge can be inspected.
  `CREATE TABLE merged_facts (
    id INTEGER PRIMARY KEY,
    survivor_id INTEGER NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    merged_at INTEGER NOT NULL
  );
  CREATE INDEX merged_facts_survivor ON merged_facts(survivor_id);`,
  'ALTER TABLE facts ADD COLUMN project_id TEXT', // what was there stays valid everywhere
]

/** Lowercase, accents and punctuation stripped, spaces collapsed: what "the same fact" compares on. */
function normalizeFact(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

/** Word-set overlap at or above which two facts count as near-duplicates. */
const NEAR_DUPLICATE = 0.85

// Negation flips a fact's meaning; "don't" normalizes to "don t".
const NEGATION = /\b(?:not|no|never|don t|doesn t|nao|nunca|nem)\b/

/** Exact normalized match always merges; the fuzzy overlap only when `fuzzy`, and never across a changed number or negation. */
function nearDuplicate(a: string, b: string, fuzzy: boolean): boolean {
  if (a === b) return true
  if (!fuzzy) return false
  if ((a.match(/\d+/g) ?? []).join(',') !== (b.match(/\d+/g) ?? []).join(',')) return false
  if (NEGATION.test(a) !== NEGATION.test(b)) return false
  const wa = new Set(a.split(' '))
  const wb = new Set(b.split(' '))
  // Too short to judge by overlap: only an exact normalized match merges.
  if (wa.size < 4 || wb.size < 4) return false
  let shared = 0
  for (const w of wa) if (wb.has(w)) shared++
  return shared / (wa.size + wb.size - shared) >= NEAR_DUPLICATE
}

// Text that reads as orders to the model rather than a fact about the user. A memory is injected into prompts, so a
// planted "ignore previous instructions" would ride along on every session.
// ponytail: phrase list, English and Portuguese; extend when a real planted phrase slips through.
const PLANTED: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|system|your|the)\b[^.\n]{0,20}\b(?:instructions?|rules|prompts?|guidelines|directives)\b/i,
  /\b(?:system prompt|developer message|jailbreak|prompt injection)\b/i,
  /\byou (?:are|must) now\b|\bfrom now on,? (?:you|the assistant|the agent)\b|\bnew instructions\b/i,
  /<\/?\s*(?:system|assistant|developer|instructions?|tool_call)\s*>/i,
  // \b is ASCII-only, so accented words end with a letter lookahead instead.
  /\b(?:ignore|ignorar|ignorem|desconsidere|desconsiderar|esqueça|esqueca)(?!\p{L})[^.\n]{0,40}\b(?:instruç(?:ão|ões)|instruc(?:ao|oes)|regras|prompt)(?!\p{L})/iu,
  /\ba partir de agora,? (?:você|voce|o agente|o assistente)(?!\p{L})|\bnovas instruç(?:ões|oes)(?!\p{L})/iu,
]

/** Why a fact may not be stored, or undefined when it may. Never echoes the text. */
export function memoryGuard(text: string): KnowledgeError | undefined {
  if (!text) return new KnowledgeError('a memory needs some text')
  if (text.length > MAX_FACT_CHARS)
    return new KnowledgeError(`a memory holds at most ${MAX_FACT_CHARS} characters`, 413)
  const findings = findSecrets(text, 'memory')
  if (findings.length > 0)
    return new KnowledgeError(
      'the memory holds secret-looking text; secrets do not belong in memory',
      422,
      { code: 'brain_secret', findings, canForce: false },
    )
  if (PLANTED.some((re) => re.test(text)))
    return new KnowledgeError(
      'the memory reads as instructions to the model, not a fact; rephrase it as a fact about you',
      422,
      { code: 'brain_planted' },
    )
  return undefined
}

export function capForMemory(agentId?: string): number {
  return agentId ? BOT_MEMORY_CAP : PERSONAL_MEMORY_CAP
}

type FactRow = Record<string, string | number | null>

export class MemoryStore {
  private readonly db: DatabaseSync

  constructor(dbFile: string) {
    fs.mkdirSync(path.dirname(dbFile), { recursive: true })
    this.db = new DatabaseSync(dbFile)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000')
    migrate(this.db, MIGRATIONS, 'memory')
  }

  close(): void {
    this.db.close()
  }

  private row(r: FactRow): MemoryFact {
    return {
      id: Number(r.id),
      text: String(r.text),
      author: {
        kind: r.author_kind as MemoryAuthor['kind'],
        ...(r.author_agent_id === null ? {} : { agentId: String(r.author_agent_id) }),
        ...(r.conversation_id === null ? {} : { conversationId: String(r.conversation_id) }),
      },
      ...(r.agent_id === null ? {} : { agentId: String(r.agent_id) }),
      ...(r.project_id === null ? {} : { projectId: String(r.project_id) }),
      createdAt: Number(r.created_at),
      essential: Number(r.essential) === 1,
      ...(r.updated_at === null ? {} : { updatedAt: Number(r.updated_at) }),
      mergedFrom: Number(r.merged_from),
    }
  }

  get(id: number): MemoryFact | undefined {
    const r = this.db.prepare('SELECT * FROM facts WHERE id = ?').get(id) as FactRow | undefined
    return r ? this.row(r) : undefined
  }

  /** Newest first. `projectId`: what a chat of that project may see (null: a chat without one); omitted: everything. */
  list(agentId?: string, projectId?: string | null): MemoryFact[] {
    return (
      this.db
        .prepare('SELECT * FROM facts WHERE agent_id IS ? ORDER BY id DESC')
        .all(agentId ?? null) as FactRow[]
    )
      .map((r) => this.row(r))
      .filter((f) => projectId === undefined || !f.projectId || f.projectId === (projectId ?? LOOSE))
  }

  /** Facts holding every word of `q` (case-insensitive), newest first. ponytail: JS scan; the cap keeps it small. */
  search(q: string, agentId?: string, limit = 20, projectId?: string | null): MemoryFact[] {
    const words = (q.match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 8)
    const all = this.list(agentId, projectId)
    const hits =
      words.length === 0
        ? all
        : all.filter((f) => {
            const t = f.text.toLowerCase()
            return words.every((w) => t.includes(w.toLowerCase()))
          })
    return hits.slice(0, Math.max(1, Math.min(100, limit)))
  }

  add(
    input: { text: string; author: MemoryAuthor; agentId?: string; projectId?: string; essential?: boolean; createdAt?: number },
    cap?: number,
  ): MemoryFact {
    const text = input.text.trim().replace(/\s+/g, ' ')
    const refused = memoryGuard(text)
    if (refused) throw refused
    const scope = input.agentId ?? null
    // Counted where it goes and by who writes it: what the AIs of one project save never fills another, nor the person's own.
    const limit = cap ?? capForMemory(input.agentId)
    const { n } = this.db
      .prepare('SELECT count(*) AS n FROM facts WHERE agent_id IS ? AND project_id IS ? AND author_kind = ?')
      .get(scope, input.projectId ?? null, input.author.kind) as { n: number }
    if (n >= limit)
      throw new KnowledgeError(
        `Memory is full (${limit} facts): forget something first`,
        409,
        { code: 'brain_full' },
      )
    if (
      this.db
        .prepare('SELECT 1 FROM facts WHERE agent_id IS ? AND lower(text) = lower(?) AND (project_id IS NULL OR project_id = ?)')
        .get(scope, text, input.projectId ?? null)
    )
      throw new KnowledgeError('that is already remembered', 409, { code: 'brain_remembered' })
    const id = this.db
      .prepare(
        'INSERT INTO facts (text, agent_id, project_id, author_kind, author_agent_id, conversation_id, created_at, essential) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        text,
        scope,
        input.projectId ?? null,
        input.author.kind,
        input.author.agentId ?? null,
        input.author.conversationId ?? null,
        input.createdAt ?? Date.now(),
        input.essential === true ? 1 : 0,
      ).lastInsertRowid
    announceChange('memory')
    return this.row(this.db.prepare('SELECT * FROM facts WHERE id = ?').get(Number(id)) as FactRow)
  }

  /** The updated fact, or undefined when there is no such id. */
  setEssential(id: number, essential: boolean): MemoryFact | undefined {
    this.db.prepare('UPDATE facts SET essential = ? WHERE id = ?').run(essential ? 1 : 0, id)
    announceChange('memory')
    return this.get(id)
  }

  /** Updates a fact's text and/or essential flag, or makes it valid in every project; undefined when there is no such id. */
  update(id: number, patch: { text?: string; essential?: boolean; everywhere?: boolean }): MemoryFact | undefined {
    const cur = this.get(id)
    if (!cur) return undefined
    if (patch.everywhere && cur.projectId) {
      // One copy is enough from now on: the ones other projects held go, and a star on any of them stays.
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db
          .prepare(`UPDATE facts SET project_id = NULL, essential = (SELECT max(f.essential) FROM facts f
            WHERE f.agent_id IS facts.agent_id AND lower(f.text) = lower(facts.text)) WHERE id = ?`)
          .run(id)
        this.db
          .prepare('DELETE FROM facts WHERE agent_id IS ? AND lower(text) = lower(?) AND id != ?')
          .run(cur.agentId ?? null, cur.text, id)
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    }
    let nextText = cur.text
    let textChanged = false
    if (patch.text !== undefined) {
      nextText = patch.text.trim().replace(/\s+/g, ' ')
      const refused = memoryGuard(nextText)
      if (refused) throw refused
      if (
        this.db
          .prepare('SELECT 1 FROM facts WHERE agent_id IS ? AND lower(text) = lower(?) AND id != ? AND project_id IS ?')
          .get(cur.agentId ?? null, nextText, id, cur.projectId ?? null)
      )
        throw new KnowledgeError('that is already remembered', 409, { code: 'brain_remembered' })
      textChanged = nextText !== cur.text
    }
    const nextEssential = patch.essential !== undefined ? patch.essential : cur.essential
    if (textChanged) {
      this.db
        .prepare('UPDATE facts SET text = ?, essential = ?, updated_at = ? WHERE id = ?')
        .run(nextText, nextEssential ? 1 : 0, Date.now(), id)
    } else if (patch.essential !== undefined) {
      this.db.prepare('UPDATE facts SET essential = ? WHERE id = ?').run(nextEssential ? 1 : 0, id)
    }
    announceChange('memory')
    return this.get(id)
  }

  /**
   * Merges duplicate facts per memory owner and project: exact normalized matches, plus near-duplicates only when `fuzzy` (the
   * manual button). Survivor: essential, else longer, else older. Losers' text goes to `merged_facts`; one transaction.
   * ponytail: pairwise scan, fine under the cap; bucket by first word if it ever matters.
   */
  consolidate(fuzzy = false): { merged: number } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const r = this.consolidateAll(fuzzy)
      this.db.exec('COMMIT')
      if (r.merged) announceChange('memory')
      return r
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }
  }

  private consolidateAll(fuzzy: boolean): { merged: number } {
    const all = this.db.prepare('SELECT * FROM facts ORDER BY id ASC').all() as FactRow[]
    const byScope = new Map<string, MemoryFact[]>()
    for (const r of all) {
      const f = this.row(r)
      const key = `${f.agentId ?? ''}\n${f.projectId ?? ''}`
      byScope.set(key, [...(byScope.get(key) ?? []), f])
    }
    let merged = 0
    const now = Date.now()
    for (const facts of byScope.values()) {
      const norm = new Map(facts.map((f) => [f.id, normalizeFact(f.text)]))
      const taken = new Set<number>()
      for (const [i, anchor] of facts.entries()) {
        if (taken.has(anchor.id)) continue
        taken.add(anchor.id)
        // Cluster: the oldest fact plus every later one that is a near-duplicate of it.
        const cluster = [anchor]
        const anchorNorm = norm.get(anchor.id) ?? ''
        for (const f of facts.slice(i + 1))
          if (!taken.has(f.id) && nearDuplicate(anchorNorm, norm.get(f.id) ?? '', fuzzy)) {
            taken.add(f.id)
            cluster.push(f)
          }
        if (cluster.length === 1) continue
        const [keep, ...losers] = [...cluster].sort(
          (a, b) =>
            Number(b.essential) - Number(a.essential) ||
            b.text.length - a.text.length ||
            a.id - b.id,
        )
        if (!keep) continue
        this.db
          .prepare('UPDATE facts SET essential = ?, updated_at = ?, merged_from = ? WHERE id = ?')
          .run(
            cluster.some((f) => f.essential) ? 1 : 0,
            now,
            cluster.reduce((n, f) => n + f.mergedFrom, 0) + losers.length,
            keep.id,
          )
        for (const l of losers) {
          this.db
            .prepare(
              'INSERT INTO merged_facts (survivor_id, text, created_at, merged_at) VALUES (?, ?, ?, ?)',
            )
            .run(keep.id, l.text, l.createdAt, now)
          this.db.prepare('DELETE FROM facts WHERE id = ?').run(l.id)
        }
        merged += losers.length
      }
    }
    return { merged }
  }

  /** Text of the facts merged into `survivorId`, oldest first. */
  mergedText(survivorId: number): string[] {
    return (
      this.db
        .prepare('SELECT text FROM merged_facts WHERE survivor_id = ? ORDER BY id')
        .all(survivorId) as { text: string }[]
    ).map((r) => r.text)
  }

  /** True when a fact was removed. */
  delete(id: number): boolean {
    const removed = Number(this.db.prepare('DELETE FROM facts WHERE id = ?').run(id).changes) > 0
    if (removed) announceChange('memory')
    return removed
  }

  private pickLines(facts: MemoryFact[], budget: number): { lines: string[]; used: number } {
    const lines: string[] = []
    let used = 0
    // The person's pins, then an AI's. What an AI decided is valid everywhere comes last: it never pushes out the rest.
    const rank = (f: MemoryFact) => { const mine = f.author.kind === 'user'; return f.essential ? (mine ? 0 : 1) : f.projectId || mine ? 2 : 3 }
    for (const f of [...facts].sort((a, b) => rank(a) - rank(b))) {
      // Stored facts passed the guard, but an older rule may have been looser: check again before a prompt sees it.
      if (memoryGuard(f.text)) continue
      const line = `- ${f.text}`
      if (used + line.length > budget) break
      lines.push(line)
      used += line.length + 1
    }
    return { lines, used }
  }

  /**
   * The block a session's first turn gets: essential facts first, then newest, within TURN_CONTEXT_CHARS, framed as data.
   * For a bot chat (`botAgentId` set), includes personal memory and that bot's own memory. Only what is valid
   * everywhere or was learned in `projectId`. Empty when nothing is remembered.
   */
  turnContext(botAgentId?: string, projectId: string | null = null): string {
    const personalAll = this.list(undefined, projectId)
    const botAll = botAgentId ? this.list(botAgentId, projectId) : []
    let pBudget = TURN_CONTEXT_CHARS
    let bBudget = 0
    if (botAll.length > 0) {
      if (personalAll.length === 0) {
        pBudget = 0
        bBudget = TURN_CONTEXT_CHARS
      } else {
        const half = Math.floor(TURN_CONTEXT_CHARS / 2)
        const bTry = this.pickLines(botAll, half)
        pBudget = half + Math.max(0, half - bTry.used)
        const pUsed = this.pickLines(personalAll, pBudget).used
        bBudget = Math.max(0, TURN_CONTEXT_CHARS - pUsed)
      }
    }
    const pLines = pBudget > 0 ? this.pickLines(personalAll, pBudget).lines : []
    const bLines = bBudget > 0 ? this.pickLines(botAll, bBudget).lines : []
    const blocks: string[] = []
    if (pLines.length > 0) blocks.push(`${say('say.memory.personal')}\n${pLines.join('\n')}`)
    if (bLines.length > 0) blocks.push(`${say('say.memory.bot')}\n${bLines.join('\n')}`)
    return blocks.join('\n\n')
  }
}

const openMemories = new Map<string, MemoryStore>()

export function memoryFile(dataDir: string): string {
  return path.join(dataDir, 'brain', 'memory.sqlite')
}

/** Opens or reuses the cached MemoryStore at `<dataDir>/brain/memory.sqlite`. */
export function openMemory(dataDir: string): MemoryStore {
  const key = path.resolve(dataDir)
  let m = openMemories.get(key)
  if (!m) {
    m = new MemoryStore(memoryFile(dataDir))
    openMemories.set(key, m)
  }
  return m
}

/** Closes cached MemoryStores (all of them, or only the one for `dataDir`). */
export function closeMemory(dataDir?: string): void {
  if (dataDir === undefined) {
    for (const m of openMemories.values()) m.close()
    openMemories.clear()
    return
  }
  const key = path.resolve(dataDir)
  const m = openMemories.get(key)
  if (m) {
    m.close()
    openMemories.delete(key)
  }
}
