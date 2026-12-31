import assert from 'node:assert/strict'
import test from 'node:test'
import { botProjects } from '../shared/sidebar.js'

test('a bot is listed under every project it chats in or whose team has it, the last one it talked in first', () => {
  const conv = (agentId: string, projectId: string | null, lastMessageAt: number, archived = false) => ({ agentId, projectId, lastMessageAt, archived })
  const team = (agentId: string) => ({ members: [{ agentId, provider: null, model: null, level: null }], leaderId: null, edges: [] })
  const places = botProjects(
    [conv('caio', 'loja', 1), conv('caio', 'site', 5), conv('caio', null, 9), conv('caio', 'velho', 7, true), conv('caio', 'apagado', 8), conv('lia', null, 2)],
    [{ id: 'loja', team: null }, { id: 'site', team: team('caio') }, { id: 'velho', team: team('nina') }] as Parameters<typeof botProjects>[1],
  )
  assert.deepEqual([...places], [['caio', ['site', 'loja']], ['nina', ['velho']]])
})
