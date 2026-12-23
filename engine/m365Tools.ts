// Microsoft 365's base tier tools: our MCP server (engine/mcp.ts) calls the route below, which runs them on Graph through
// the connector's sign-in (engine/m365Auth.ts). Apart from m365Auth.ts on purpose: this file needs agentTools.ts (approval),
// which reaches api.ts, and the engine imports m365Auth.ts; together they would be an import cycle at load.
import fs from 'node:fs'
import path from 'node:path'
import { M365_TOOL_CAP, type M365Cap, type M365Tool } from '../shared/m365.js'
import { conversationLevel, requestMcpApproval } from './agentTools.js'
import type { Route } from './api.js'
import { m365ForProject } from './connectors.js'
import { graphError, type GraphRes, type M365 } from './m365Auth.js'
import { redact } from './redact.js'
import { getConv, isObj } from './rows.js'
import { say } from './say.js'
import { guestOfAgent } from './store.js'

const WEEK = 7 * 24 * 60 * 60_000
const MAX_TEXT = 24_000
const MAX_FILE = 20 * 1024 * 1024
const TEXTUAL = /^text\/|json|xml|csv|markdown/i
const TEXT_EXT = /\.(txt|md|csv|json|xml|html?|log|ya?ml)$/i

const ok = (r: GraphRes): GraphRes => {
  if (r.status >= 200 && r.status < 300) return r
  throw new Error(graphError(r))
}
const at = (o: unknown, p: string): unknown => p.split('.').reduce<unknown>((v, k) => (isObj(v) ? v[k] : undefined), o)
const rows = (j: unknown, p = 'value'): Record<string, unknown>[] => {
  const v = at(j, p)
  return Array.isArray(v) ? v.filter(isObj) : []
}
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const clamp = (v: unknown, lo: number, hi: number, def: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.floor(v))) : def
const addrs = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && /^[^\s@]+@[^\s@]+$/.test(x.trim())).map((x) => x.trim())
const plain = (html: unknown) => str(html).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
const e = encodeURIComponent

function day(v: unknown, fallback: number): string {
  const ms = typeof v === 'string' && v.trim() ? Date.parse(v) : NaN
  return new Date(Number.isNaN(ms) ? fallback : ms).toISOString()
}

async function runTool(m: M365, id: string, tool: M365Tool, a: Record<string, unknown>, caps: readonly M365Cap[], filesDir: string): Promise<unknown> {
  const mail = (x: Record<string, unknown>) => ({ id: x.id, subject: x.subject, from: at(x, 'from.emailAddress.address'),
    fromName: at(x, 'from.emailAddress.name'), date: x.receivedDateTime })
  switch (tool) {
    case 'm365_mail_search': {
      const top = clamp(a.top, 1, 50, 15)
      const q = str(a.query).replace(/"/g, '')
      const sel = '$select=id,subject,from,receivedDateTime,bodyPreview,isRead'
      const r = ok(await m.graph(id, q ? `/me/messages?$search=${e(`"${q}"`)}&$top=${top}&${sel}`
        : `/me/mailFolders/inbox/messages?$top=${top}&$orderby=${e('receivedDateTime desc')}&${sel}`))
      return rows(r.json).map((x) => ({ ...mail(x), preview: x.bodyPreview, unread: x.isRead === false }))
    }
    case 'm365_mail_read': {
      const r = ok(await m.graph(id, `/me/messages/${e(str(a.id))}?$select=id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,webLink`,
        { headers: { prefer: 'outlook.body-content-type="text"' } }))
      const list = (k: string) => rows(r.json, k).map((x) => at(x, 'emailAddress.address'))
      return { ...mail(isObj(r.json) ? r.json : {}), to: list('toRecipients'), cc: list('ccRecipients'), link: at(r.json, 'webLink'),
        body: str(at(r.json, 'body.content')).slice(0, MAX_TEXT) }
    }
    case 'm365_mail_send': {
      const to = addrs(a.to)
      const cc = addrs(a.cc)
      const recipient = (address: string) => ({ emailAddress: { address } })
      ok(await m.graph(id, '/me/sendMail', { method: 'POST', body: { saveToSentItems: true, message: { subject: str(a.subject),
        body: { contentType: 'Text', content: typeof a.body === 'string' ? a.body : '' }, toRecipients: to.map(recipient), ccRecipients: cc.map(recipient) } } }))
      return { sent: true, to, cc }
    }
    case 'm365_calendar_list': {
      const start = day(a.start, Date.now())
      const end = day(a.end, Date.parse(start) + WEEK)
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
      const r = ok(await m.graph(id, `/me/calendarView?startDateTime=${e(start)}&endDateTime=${e(end)}&$top=50&$orderby=${e('start/dateTime')}`
        + '&$select=subject,start,end,location,organizer,isOnlineMeeting,onlineMeeting,webLink', { headers: { prefer: `outlook.timezone="${tz}"` } }))
      return { timeZone: tz, events: rows(r.json).map((x) => ({ subject: x.subject, start: at(x, 'start.dateTime'), end: at(x, 'end.dateTime'),
        where: at(x, 'location.displayName') || undefined, organizer: at(x, 'organizer.emailAddress.name'),
        joinUrl: at(x, 'onlineMeeting.joinUrl'), link: x.webLink })) }
    }
    case 'm365_teams_chats': {
      const top = clamp(a.top, 1, 50, 20)
      const chatId = str(a.chatId)
      if (chatId) {
        const r = ok(await m.graph(id, `/me/chats/${e(chatId)}/messages?$top=${top}`))
        return rows(r.json).map((x) => ({ from: at(x, 'from.user.displayName'), at: x.createdDateTime, text: plain(at(x, 'body.content')).slice(0, 2_000) }))
      }
      const r = ok(await m.graph(id, `/me/chats?$expand=lastMessagePreview&$top=${top}&$orderby=${e('lastMessagePreview/createdDateTime desc')}`))
      return rows(r.json).map((x) => ({ chatId: x.id, topic: x.topic ?? undefined, type: x.chatType,
        last: { from: at(x, 'lastMessagePreview.from.user.displayName'), at: at(x, 'lastMessagePreview.createdDateTime'),
          text: plain(at(x, 'lastMessagePreview.body.content')).slice(0, 500) } }))
    }
    case 'm365_files_search': {
      const q = str(a.query)
      if (!q) throw new Error('query required')
      const top = clamp(a.top, 1, 25, 10)
      const item = (x: unknown) => ({ name: at(x, 'name'), link: at(x, 'webUrl'), driveId: at(x, 'parentReference.driveId'), itemId: at(x, 'id'),
        modified: at(x, 'lastModifiedDateTime'), size: at(x, 'size') })
      if (caps.includes('sites')) { // OneDrive and SharePoint in one search
        const r = ok(await m.graph(id, '/search/query', { method: 'POST', body: { requests: [{ entityTypes: ['driveItem'], query: { queryString: q }, size: top }] } }))
        return rows(r.json).flatMap((v) => rows(v, 'hitsContainers')).flatMap((h) => rows(h, 'hits'))
          .map((h) => ({ ...item(h.resource), summary: plain(h.summary) }))
      }
      const r = ok(await m.graph(id, `/me/drive/root/search(q='${e(q.replace(/'/g, "''"))}')?$top=${top}`))
      return rows(r.json).map(item)
    }
    case 'm365_file_read': {
      const base = `/drives/${e(str(a.driveId))}/items/${e(str(a.itemId))}`
      const meta = ok(await m.graph(id, `${base}?$select=id,name,size,webUrl,file`))
      const name = str(at(meta.json, 'name')) || 'arquivo'
      if (Number(at(meta.json, 'size')) > MAX_FILE) throw new Error(`too big to download (over 20 MB): open it at ${String(at(meta.json, 'webUrl'))}`)
      const body = ok(await m.graph(id, `${base}/content`))
      const bytes = body.bytes ?? Buffer.from(JSON.stringify(body.json ?? null))
      fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 })
      const file = path.join(filesDir, `${str(a.itemId).replace(/[^\w-]/g, '').slice(0, 12)}-${name.replace(/[^\w.\- ]+/g, '_').slice(0, 120)}`)
      fs.writeFileSync(file, bytes, { mode: 0o600 })
      const textual = TEXTUAL.test(body.type) || TEXT_EXT.test(name)
      return { name, path: file, link: at(meta.json, 'webUrl'), bytes: bytes.length, ...(textual ? { text: bytes.toString('utf8').slice(0, MAX_TEXT) } : {}) }
    }
  }
}

export const m365Routes: Route[] = [
  {
    method: 'POST',
    path: /^\/api\/conversations\/([^/]+)\/m365$/,
    async run(c, _req, _url, m, body) {
      const conv = getConv(c.db, m[1]!)
      if (!conv) return { status: 404, body: { error: 'not_found' } }
      if (!isObj(body) || typeof body.tool !== 'string' || !(body.tool in M365_TOOL_CAP)) return { status: 400, body: { error: 'bad_request' } }
      const tool = body.tool as M365Tool
      // The owner's mail, calendar and files never answer a guest of a shared project.
      if (guestOfAgent(c.db, conv.id, (c.caller?.kind === 'token' && c.caller.agent?.agentId) || conv.agent_id) !== null)
        return { status: 200, body: { error: "Microsoft 365 is the project owner's: it is not used on a guest's request." } }
      // The connector that applies to this chat (its project and agent), and only while our app id is set.
      const link = c.m365?.baseAvailable() ? m365ForProject(c.dirs.data, conv.project_id, conv.agent_id) : null
      if (!c.m365 || !link) return { status: 200, body: { error: 'Microsoft 365 is not connected for this chat.' } }
      const cap = M365_TOOL_CAP[tool]
      if (!link.caps.includes(cap)) return { status: 200, body: { error: `This Microsoft account did not allow it (capability "${cap}" is off).` } }
      const args = isObj(body.args) ? body.args : {}
      if (tool === 'm365_mail_send') {
        const to = addrs(args.to)
        if (!to.length || !str(args.subject)) return { status: 200, body: { error: 'to (at least one address) and subject are required' } }
        // Sending mail leaves this computer in the person's name: always asked, whatever the chat's access level.
        const approval = await requestMcpApproval(c, conv.id, {
          tool: 'm365_mail_send',
          summary: say('say.ask.mail', { to: to.join(', '), subject: str(args.subject) }).slice(0, 200),
          input: { to, cc: addrs(args.cc), subject: str(args.subject), body: (typeof args.body === 'string' ? args.body : '').slice(0, 1_000) },
          level: conversationLevel(c, conv.id, conv.agent_id),
        })
        if (!approval.ok) return { status: 200, body: { error: approval.error } }
      }
      try {
        return { status: 200, body: { result: await runTool(c.m365, link.id, tool, args, link.caps, path.join(c.dirs.data, 'm365-files')) } }
      } catch (err) {
        return { status: 200, body: { error: redact(err instanceof Error ? err.message : String(err)) } }
      }
    },
  },
]
