// Microsoft 365 base tier: what the account can grant by itself through Microsoft Graph (delegated scopes), and the tools
// every AI gets from our MCP server for each capability. The full tier (Work IQ) is engine/workiq.ts.
import type { McpToolSpec } from './agentTools.js'

/** Our public app's id (docs/operations/m365-app.md). Empty until registered: the base tier stays hidden while it is.
 *  The setting m365ClientId (and OPENWIZARD_M365_CLIENT_ID) wins over it. */
export const DEFAULT_M365_CLIENT_ID = ''

/** Always asked for: sign-in, the account's name and a refresh token. */
export const M365_CORE_SCOPES = ['openid', 'profile', 'offline_access', 'User.Read'] as const

/** One capability per scope set: each is on only when every scope in it was granted. */
export const M365_CAPS = {
  mail: ['Mail.Read'],
  send: ['Mail.Send'],
  calendar: ['Calendars.Read'],
  chats: ['Chat.Read'],
  channels: ['ChannelMessage.Read.All'],
  files: ['Files.Read.All'],
  sites: ['Sites.Read.All'],
} as const satisfies Record<string, readonly string[]>
export type M365Cap = keyof typeof M365_CAPS
export const M365_CAP_IDS = Object.keys(M365_CAPS) as M365Cap[]
export const isM365Cap = (v: unknown): v is M365Cap => typeof v === 'string' && v in M365_CAPS

/** Capabilities the granted scopes cover (Graph may answer "https://graph.microsoft.com/Mail.Read" or "mail.read"). */
export function m365CapsOf(scopes: readonly string[]): M365Cap[] {
  const got = new Set(scopes.map((s) => s.replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase()))
  return M365_CAP_IDS.filter((c) => M365_CAPS[c].every((s) => got.has(s.toLowerCase())))
}

/** Each tool and the capability it needs (files_search also uses sites when on). ponytail: no channel tool yet, since
 *  listing teams needs a scope we do not ask for; the channels capability is kept for when one is added. */
export const M365_TOOL_CAP = {
  m365_mail_search: 'mail',
  m365_mail_read: 'mail',
  m365_mail_send: 'send',
  m365_calendar_list: 'calendar',
  m365_teams_chats: 'chats',
  m365_files_search: 'files',
  m365_file_read: 'files',
} as const satisfies Record<string, M365Cap>
export type M365Tool = keyof typeof M365_TOOL_CAP

const KW = ['microsoft', 'office', '365', 'outlook']
export const M365_TOOLS: readonly McpToolSpec[] = [
  { name: 'm365_mail_search', category: 'microsoft365', keywords: [...KW, 'email', 'mail', 'inbox'],
    description: "Search the person's Microsoft 365 mailbox (Outlook). Without query, lists the newest inbox messages. Returns id, subject, sender, date and a preview.",
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Words to search for (sender, subject, body)' },
      top: { type: 'integer', description: 'How many (1..50, default 15)' } } } },
  { name: 'm365_mail_read', category: 'microsoft365', keywords: [...KW, 'email', 'mail', 'message'],
    description: 'Read one Microsoft 365 e-mail by id (from m365_mail_search): sender, recipients, date and the text body.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
  { name: 'm365_mail_send', category: 'microsoft365', keywords: [...KW, 'email', 'mail', 'send', 'reply'],
    description: 'Send an e-mail from the person\'s Microsoft 365 account. Always asks the person to approve it first.',
    inputSchema: { type: 'object', required: ['to', 'subject', 'body'], properties: {
      to: { type: 'array', items: { type: 'string' }, description: 'Recipient addresses' },
      cc: { type: 'array', items: { type: 'string' } },
      subject: { type: 'string' }, body: { type: 'string', description: 'Plain text' } } } },
  { name: 'm365_calendar_list', category: 'microsoft365', keywords: [...KW, 'calendar', 'meetings', 'agenda', 'events'],
    description: "List the person's Microsoft 365 calendar events between two dates (default: now to 7 days ahead).",
    inputSchema: { type: 'object', properties: { start: { type: 'string', description: 'ISO date or date-time' },
      end: { type: 'string', description: 'ISO date or date-time' } } } },
  { name: 'm365_teams_chats', category: 'microsoft365', keywords: [...KW, 'teams', 'chat', 'messages'],
    description: "Read the person's Teams chats. Without chatId, lists recent chats with their last message; with chatId, its latest messages.",
    inputSchema: { type: 'object', properties: { chatId: { type: 'string' }, top: { type: 'integer', description: '1..50, default 20' } } } },
  { name: 'm365_files_search', category: 'microsoft365', keywords: [...KW, 'onedrive', 'sharepoint', 'documents', 'files'],
    description: 'Search documents in OneDrive (and SharePoint, when allowed). Returns name, where it is, link, driveId and itemId.',
    inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' },
      top: { type: 'integer', description: '1..25, default 10' } } } },
  { name: 'm365_file_read', category: 'microsoft365', keywords: [...KW, 'onedrive', 'sharepoint', 'download', 'document'],
    description: 'Download one OneDrive/SharePoint file (driveId + itemId from m365_files_search) to a local file and return its path; text files also return their text.',
    inputSchema: { type: 'object', required: ['driveId', 'itemId'], properties: { driveId: { type: 'string' }, itemId: { type: 'string' } } } },
]

/** The tools an AI gets for these capabilities. */
export const m365ToolsFor = (caps: readonly string[]): McpToolSpec[] =>
  M365_TOOLS.filter((t) => caps.includes(M365_TOOL_CAP[t.name as M365Tool]))

export const WORKIQ_PACKAGE = '@microsoft/workiq'
/** The connector's MCP server: `npx -y @microsoft/workiq mcp` (the catalog stores the same). */
export const WORKIQ_MCP = { command: 'npx', args: ['-y', WORKIQ_PACKAGE, 'mcp'] } as const

/** Environment variables that suppress interactive browser prompts (WAM is off via the CLI config key disableBrokeredAuth) when running Work IQ for agents. */
export const NON_INTERACTIVE_WORKIQ_ENV: Readonly<Record<string, string>> = {
  CI: 'true',
  NO_COLOR: '1',
  BROWSER: 'none',
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
// Prompts, expired-session codes, or interactive auth messages from Work IQ / MSAL / WAM.
const WORKIQ_AUTH_PROMPT_RE =
  /devicelogin|microsoft\.com\/devicelogin|enter the code\s+[A-Z0-9-]{6,12}|sign[ -]?in\b|log ?in\b|open(?:ing)?[^\n]{0,30}browser|interaction_required|login_required|consent_required|AADSTS(50076|50079|50173|65001|65004|70008|700082|90094|90008)\b|token[^\n]{0,30}expired|session[^\n]{0,30}expired|re-?authenticate|vamos entrar/i

/** True when a local connector command/args invokes Microsoft's Work IQ CLI. */
export function isWorkiqCommand(command?: string, args?: readonly string[]): boolean {
  const cmd = (command ?? '').trim().toLowerCase()
  if (/(^|[\\/])workiq(\.(exe|cmd|bat))?$/.test(cmd)) return true
  return (args ?? []).some((a) => /(^|\/|@microsoft\/)workiq(@|$)/i.test(a.trim()))
}

/** True when Work IQ output asks the person to sign in or reports an expired/revoked session. */
export function isWorkiqAuthPrompt(output: string): boolean {
  return WORKIQ_AUTH_PROMPT_RE.test(output.replace(ANSI_RE, ''))
}
