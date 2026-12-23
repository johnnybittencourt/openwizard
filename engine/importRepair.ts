// What an older version of the importer left out or got wrong in chats it had already brought: who wrote each message, tool
// answers, steps, snapshots, files and older versions of notes. Only imported rows are written; a chat, note or message the
// person deleted or changed here stays as it is. Each chat is done once, in short transactions so nothing waits for it (stopped
// halfway, the next start goes on from there), and the previous app's folder is only read. It runs by itself some time after the start, after a backup;
// with the old folder gone, or none of the chats in it, it does nothing and they wait for a start or an import that finds them.
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { ImportReport } from '../shared/import.js'
import { attachDir } from './attachments.js'
import { tx } from './db.js'
import { bringNoteVersions, attachNamedFiles, copyFile, fillTurn, indexSourceAttachments, kvSet, KV_LAST_REPORT, leftSomething, mapKey,
  originMeta, readSnapshots, readSource, readSourceProviderConfig, readSourceSettingsFull, readStateDb, resolveProvider, runsOf, runTimes, screenChoices, sourceChats, writeTurn,
  type ImportTarget, type Snapshots, type SourceState, type TurnPlace } from './importer.js'
import { conv, emit, getConv, getTurn, insert, kvGet, many, one, run as sqlRun } from './rows.js'
import type { Session } from './model.js'

export type Repaired = { chats: number; failed: number; authors: number; steps: number; failures: number; checkpoints: number; turns: number; files: number; noteVersions: number }
export type RepairOpts = Omit<ImportTarget, 'onProgress'> & { backup(had?: string /* the copy this repair already made */): Promise<string>; closing?(): boolean }

const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 20)) // whatever the person is doing goes first
const SLICE = 100 // ms of writing at a time
const KV_COPY = 'import:repair_copy' // the backup of a repair still going on
const KV_LOOKED = 'import:repair_looked' // a source with nothing for the chats that wait

/** Chats an import brought whose rows were not completed yet. One in the trash waits: it is done if it comes back. */
const pending = (o: RepairOpts): { threadId: string; convId: string }[] =>
  many<{ threadId: string; convId: string }>(o.db, `SELECT substr(k.key, ?) threadId, c.id convId FROM kv k JOIN conversations c ON c.id = json_extract(k.value, '$')
    WHERE k.key LIKE 'import:chat:%' AND c.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM kv d WHERE d.key = ? || substr(k.key, ?))`,
  mapKey('chat', '').length + 1, mapKey('complete', ''), mapKey('chat', '').length + 1)

/** null when there is nothing to do, or the previous app's data is not there. */
export async function repairImported(o: RepairOpts): Promise<Repaired | null> {
  const { db } = o
  const last = kvGet<ImportReport>(db, KV_LAST_REPORT)
  const notesDone = mapKey('complete_notes', 'v1')
  const waiting = last ? pending(o) : []
  // A folder without the notes says nothing about them: they wait for it to be whole.
  const notes = !!last && kvGet(db, notesDone) === undefined
    && (fs.existsSync(path.join(last.sourceDir, 'brain')) || !one(db, "SELECT 1 FROM kv WHERE key LIKE 'import:note:%'"))
  if (!last || (!waiting.length && !notes)) return null
  let file = path.join(last.sourceDir, 'statev2.sqlite')
  if (!fs.existsSync(file)) return null
  const stamp = (x: string) => { const s = fs.statSync(x, { throwIfNoEntry: false }); return s && [s.size, s.mtimeMs] }
  const looked = createHash('sha256').update(JSON.stringify([file, stamp(file), stamp(`${file}-wal`), notes, waiting])).digest('hex')
  if (kvGet(db, KV_LOOKED) === looked) return null
  const tmp = path.join(o.dataDir, 'import-repair') // its own: the person may start an import meanwhile
  const done: Repaired = { chats: 0, failed: 0, authors: 0, steps: 0, failures: 0, checkpoints: 0, turns: 0, files: 0, noteVersions: 0 }
  // One that fails is left for the next start and holds nothing else back. The log says the kind of error, never what was in it.
  const attempt = async (fn: () => unknown): Promise<void> => {
    try {
      await fn()
    } catch (e) {
      done.failed++
      console.error('[import] repair:', (e as NodeJS.ErrnoException).code ?? (e as Error).name)
    }
  }
  try {
    // A log without its index (the old app was killed): one copy for all the chats, made without holding the engine.
    if (!fs.existsSync(`${file}-shm`) && (fs.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) {
      fs.mkdirSync(tmp, { recursive: true })
      const copy = path.join(tmp, 'repair.sqlite')
      await fs.promises.copyFile(file, copy)
      await fs.promises.copyFile(`${file}-wal`, `${copy}-wal`)
      file = copy
    }
    // Without any chat that was imported, it is another database or one that was reset: nothing here came from it.
    const there = readSource(file, tmp, sourceChats)
    const chats = waiting.filter((c) => there.has(c.threadId))
    const imported = many<{ id: string }>(db, "SELECT substr(key, ?) id FROM kv WHERE key LIKE 'import:chat:%'", mapKey('chat', '').length + 1)
    if (!chats.length && (!notes || (imported.length > 0 && !imported.some((x) => there.has(x.id))))) {
      kvSet(db, KV_LOOKED, looked)
      return null
    }
    kvSet(db, KV_COPY, await o.backup(kvGet<string>(db, KV_COPY))) // throws: nothing is written, and the next start tries again
    const instances = readSourceProviderConfig(last.sourceDir).instances
    const attachments = indexSourceAttachments(last.sourceDir)
    const snaps: Snapshots = new Map()
    for (const c of chats) {
      if (o.closing?.()) return done
      await pause()
      await attempt(async () => {
        const state = readSource(file, tmp, (src) => readStateDb(src, c.threadId))
        if (!state.threads.length) return // deleted over there a moment ago
        attachNamedFiles(state, last.sourceDir, attachments)
        await readSnapshots(o.git, state, snaps)
        await pause() // a big chat takes a moment to read
        if (!o.closing?.()) await repairChat(o, c, state, { instances, snaps, attachments, importedBy: last.startedAt }, done)
      })
    }
    if (notes) {
      await pause()
      if (o.closing?.()) return done
      await attempt(() => {
        const screen = screenChoices(readSourceSettingsFull(last.sourceDir, instances))
        const now = kvGet<ImportReport>(db, KV_LAST_REPORT)!
        kvSet(db, KV_LAST_REPORT, { ...now, settings: { ...screen, ...now.settings } }) // the screen applies them once
      })
      await attempt(() => {
        done.noteVersions = bringNoteVersions(db, o, (scope) => path.join(last.sourceDir, 'brain', ...(scope === 'personal' ? [scope] : ['projects', scope]), 'index.sqlite'), tmp)
        kvSet(db, notesDone, 1)
      })
    }
    if (!o.closing?.() && !done.failed) sqlRun(db, 'DELETE FROM kv WHERE key = ?', KV_COPY)
    return done
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

async function repairChat(o: RepairOpts, c: { threadId: string; convId: string }, state: SourceState,
  src: { instances: TurnPlace['instances']; snaps: Snapshots; attachments: Map<string, string>; importedBy: number }, done: Repaired): Promise<void> {
  const { db, clock } = o
  const { convId } = c
  const thread = state.threads[0]!
  const msgs = state.messagesByThread.get(c.threadId) ?? []
  // Files first, outside the transaction; a message deleted here does not get them.
  const files = msgs.flatMap((m) => {
    const id = kvGet<string>(db, mapKey('message', m.messageId))
    if (!id || !one(db, 'SELECT 1 FROM messages WHERE id = ? AND deleted_batch IS NULL', id)) return []
    return m.attachments.filter((a) => a.file && kvGet(db, mapKey('attachment', `${m.messageId}:${a.id}`)) === undefined).flatMap((a) => {
      const got = copyFile(m, a, undefined, convId, attachDir(db, convId) ?? path.join(o.dataDir, 'attachments', convId), clock.now())
      return typeof got === 'string' ? [] : [{ id, mark: mapKey('attachment', `${m.messageId}:${a.id}`), row: got.row }]
    })
  })
  // Not deleted while its files were being read, or between two transactions.
  const alive = () => { const chat = getConv(db, convId); return chat?.deleted_at === null ? chat : undefined }
  tx(db, () => {
    if (!alive()) return
    for (const f of files) {
      insert(db, 'attachments', { ...f.row, message_id: f.id })
      kvSet(db, f.mark, f.row.id)
      done.files++
    }
    for (const m of msgs) {
      const id = m.origin && kvGet<string>(db, mapKey('message', m.messageId))
      if (!id) continue
      // Its text still the imported one: a message edited here is the person's.
      const n = Number(sqlRun(db, "UPDATE messages SET author = 'system', meta = ? WHERE id = ? AND author = 'person' AND text = ?", originMeta(state, m.origin!), id, m.text).changes)
      if (!n) continue
      sqlRun(db, "UPDATE deliveries SET sender_kind = 'system' WHERE message_id = ? AND origin = 'import'", id)
      done.authors++
    }
  })
  const runs = [...runsOf(state, thread).values()]
  let held: Session | undefined
  for (let i = 0, over = false; !over;) {
    await pause()
    if (o.closing?.()) return
    over = tx(db, () => {
      const chat = alive()
      if (!chat) return true
      // The session the import made for the chat's old turns, with the agent and AI it had then.
      held ??= one<Session>(db, `SELECT s.* FROM sessions s JOIN turns t ON t.session_id = s.id JOIN deliveries d ON d.id = t.delivery_id
        WHERE t.conversation_id = ? AND d.origin = 'import' LIMIT 1`, convId)
      const agentId = held?.agent_id ?? chat.agent_id
      const provider = held?.provider ?? resolveProvider(thread.providerInstanceId || thread.defaultProvider, src.instances) ?? 'claude'
      const place: TurnPlace = { db, state, snaps: src.snaps, instances: src.instances, convId, agentId, provider, model: thread.model, cwd: chat.cwd, session: () => {
        if (!held) {
          const id = randomUUID()
          insert(db, 'sessions', { id, conversation_id: convId, agent_id: agentId, provider, provider_session_id: null, started: 0, model: thread.model, system_prompt: '',
            instructions_seen: '', seen_n: 0, state: 'retired', retired_reason: 'archived', created_at: chat.created_at, last_turn_at: chat.created_at })
          held = one<Session>(db, 'SELECT * FROM sessions WHERE id = ?', id)!
        }
        return held.id
      } }
      const until = performance.now() + SLICE
      for (; i < runs.length; i++) {
        if (performance.now() > until) return false
        const r = runs[i]!
        const turnId = kvGet<string>(db, mapKey('run', r.runId))
        const [startedAt, endedAt] = runTimes(r, chat.created_at)
        if (turnId) {
          if (!getTurn(db, turnId)) continue
          const n = fillTurn(place, r, turnId, startedAt, endedAt)
          done.steps += n.steps
          done.failures += n.failure
          done.checkpoints += n.checkpoints
        } else if (startedAt <= src.importedBy && leftSomething(state, r)) { // a later run belongs to the next import
          const id = writeTurn(place, r, kvGet<string>(db, mapKey('message', r.userMessageId)) ?? null, chat.created_at, true)
          done.turns++
          done.steps += one<{ n: number }>(db, 'SELECT count(*) n FROM tool_calls WHERE turn_id = ?', id)!.n
        }
      }
      kvSet(db, mapKey('complete', c.threadId), 1)
      // Old rows are never announced one by one: a screen takes each for something that just happened. It reads the chat again instead, once.
      emit({ db, clock, now: clock.now() }, conv(convId), 'message.restored', { conversationId: convId, batchId: 'import-repair' })
      done.chats++
      return true
    })
  }
}
