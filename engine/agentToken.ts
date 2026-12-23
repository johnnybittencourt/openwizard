// The token an agent's MCP server gets: owner rights, but tied to one (conversation, agent) lane so the API can tell the
// agent apart from the person (person-only commands). Derived from the owner token, so nothing is stored.
import { createHmac, timingSafeEqual } from 'node:crypto'

const mac = (owner: string, body: string) => createHmac('sha256', owner).update(body).digest('hex')

export function agentToken(owner: string, conversationId: string, agentId: string): string {
  const body = Buffer.from(`${conversationId}\n${agentId}`).toString('base64url')
  return `owa_${body}-${mac(owner, body)}`
}

export function agentOfToken(owner: string, header: string | undefined): { conversationId: string; agentId: string } | null {
  const m = /^Bearer owa_([\w-]+)-([0-9a-f]{64})$/.exec(header ?? '')
  const [, body = '', sig = ''] = m ?? []
  if (!m || !timingSafeEqual(Buffer.from(sig), Buffer.from(mac(owner, body)))) return null
  const [conversationId, agentId] = Buffer.from(body, 'base64url').toString().split('\n')
  return conversationId && agentId ? { conversationId, agentId } : null
}
