import assert from 'node:assert/strict'
import test from 'node:test'
import { cleanGuestName, guestMessageText, guestNeed, guestRunsNow, INVITE_TTLS, inviteAppLink, isInviteTtl, memberOwner, normalizeScopes, parseInvite,
  peerAllowed, relayAppLink, shareCovers } from './share.js'
import { base32, DEFAULT_RELAY_URL, formatCode, isRelayBase, isRelayUrl, normalizeCode, parseRelayBase, relayBase, roomOfCode } from './relay.js'

test('invites: the web link and the app link give the same host and code; anything else is refused', () => {
  const want = { base: 'http://192.168.0.7:4420', code: 'Ab_9-x' }
  assert.deepEqual(parseInvite('  http://192.168.0.7:4420/join#Ab_9-x '), want)
  assert.deepEqual(parseInvite(inviteAppLink('http://192.168.0.7:4420/', 'Ab_9-x')), want)
  assert.equal(inviteAppLink('https://ow.example.com', 'c1'), 'openwizard://join?host=https%3A%2F%2Fow.example.com&code=c1')
  assert.deepEqual(parseInvite('https://ow.example.com/team/join#c1'), { base: 'https://ow.example.com/team', code: 'c1' })
  for (const bad of ['', 'nope', 'http://h/join', 'http://h/peer#c1', 'ftp://h/join#c1', 'http://u:p@h/join#c1', 'openwizard://join?host=file%3A%2F%2Fx&code=c1',
    'openwizard://join?host=http%3A%2F%2Fh', 'openwizard://other?host=http%3A%2F%2Fh&code=c1', 'http://h/join#a b', 42])
    assert.equal(parseInvite(bad), null, String(bad))
  assert.ok(peerAllowed(['view', 'chat']) && !peerAllowed(['view']) && !peerAllowed(['view', 'team']))
})

test('short codes: typed any way they come back in one form; the app link carries only the code (and a relay not ours)', () => {
  const code = formatCode('7K4F92QX', 'M3TB8HDA')
  assert.equal(code, 'OW-7K4F-92QX-M3TB-8HDA')
  for (const typed of [code, ' ow 7k4f 92qx m3tb 8hda ', 'OW7K4F92QXM3TB8HDA', 'ow-7k4f-92qx-m3tb-8hda'])
    assert.deepEqual(parseInvite(typed), { relay: '', code }, typed)
  assert.equal(normalizeCode('OW-7K4F-92QX-M3TB-8HDO'), 'OW-7K4F-92QX-M3TB-8HD0', 'O read as zero')
  for (const bad of ['OW-7K4F-92QX', 'OW-7K4F-92QX-M3TB-8HDA-1', 'XX-7K4F-92QX-M3TB-8HDA', 'OW-7K4F-92QX-M3TB-8HD#']) assert.equal(normalizeCode(bad), null, bad)
  assert.equal(roomOfCode(code), '7K4F92QX')
  assert.equal(relayAppLink(code, DEFAULT_RELAY_URL), `openwizard://join?code=${code}`)
  assert.deepEqual(parseInvite(relayAppLink(code, DEFAULT_RELAY_URL)), { relay: '', code })
  assert.deepEqual(parseInvite(relayAppLink(code, 'wss://relay.example.org')), { relay: 'wss://relay.example.org', code })
  assert.equal(parseInvite(`openwizard://join?code=${code}&relay=${encodeURIComponent('http://x')}`), null, 'a relay is ws(s) only')
  assert.equal(parseInvite('openwizard://join?code=abc'), null)
  // The web link of the same invite stays a direct path (a host on the same network or a server of their own).
  assert.deepEqual(parseInvite(`http://192.168.0.7:4420/join#${code}`), { base: 'http://192.168.0.7:4420', code })
  assert.equal(base32(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff]), 8), 'ZZZZZZZZ')
  assert.equal(base32(new Uint8Array([0, 0, 0, 0, 0x01]), 8), '00000001')
})

test('relay bases: what the guest keeps for a host behind the relay; paths ride on it like on an address', () => {
  const b = relayBase({ room: '7K4F92QX', hostKey: 'k'.repeat(43), relay: 'wss://relay.example.org/r', personId: 'p-1' })
  assert.ok(isRelayBase(b))
  assert.deepEqual(parseRelayBase(`${b}/api/share/me?x=1`), { base: b, room: '7K4F92QX', hostKey: 'k'.repeat(43), relay: 'wss://relay.example.org/r',
    personId: 'p-1', path: '/api/share/me?x=1' })
  assert.equal(parseRelayBase(b)?.path, '/')
  for (const bad of ['http://h/api', 'owrelay://7K4F92QX/short/x/p', b.replace('wss%3A', 'http%3A')]) assert.equal(parseRelayBase(bad), null, bad)
  assert.ok(isRelayUrl('ws://127.0.0.1:9') && !isRelayUrl('https://x') && !isRelayUrl('wss://u:p@x') && !isRelayUrl(''))
})

test('scopes: canonical order, view always in, unknown ones refuse the whole list', () => {
  assert.deepEqual(normalizeScopes(['run', 'chat']), ['view', 'chat', 'run'])
  assert.deepEqual(normalizeScopes([]), ['view'])
  assert.deepEqual(normalizeScopes(['team', 'team']), ['view', 'team'])
  assert.equal(normalizeScopes(['admin']), null)
  assert.equal(normalizeScopes('view'), null)
})

test('invite expiry: 24 h like the production guest links, plus 1 h and 7 d', () => {
  assert.equal(INVITE_TTLS['24h'], 24 * 60 * 60 * 1000)
  assert.ok(isInviteTtl('1h') && isInviteTtl('7d') && !isInviteTtl('30d') && !isInviteTtl(1))
})

test('guest names: one plain line of 1..40 chars, no direction overrides', () => {
  assert.equal(cleanGuestName('  Maria   Souza '), 'Maria Souza')
  assert.equal(cleanGuestName(''), null)
  assert.equal(cleanGuestName('x'.repeat(41)), null)
  assert.equal(cleanGuestName('Ana‮oãn'), null)
  assert.equal(cleanGuestName('Ana\u0007'), null)
  assert.equal(cleanGuestName(42), null)
})

test('what a guest command needs; anything else is never a guest command', () => {
  assert.deepEqual(guestNeed('message.send'), { scope: 'chat', target: 'conversation' })
  assert.deepEqual(guestNeed('project.team'), { scope: 'team', target: 'project' })
  assert.deepEqual(guestNeed('turn.stop'), { scope: 'run', target: 'turn' })
  for (const t of ['agent.create', 'account.delete', 'conversation.delete', 'routine.create', 'models.set', 7]) assert.equal(guestNeed(t), null)
})

test('a share covers every conversation of its project and nothing else (deny by default)', () => {
  assert.ok(shareCovers({ kind: 'project', targetId: 'p1' }, { id: 'c9', projectId: 'p1' }))
  assert.ok(!shareCovers({ kind: 'project', targetId: 'p1' }, { id: 'p1', projectId: null }), 'a chat without a project')
  assert.ok(!shareCovers({ kind: 'project', targetId: 'p1' }, { id: 'c8', projectId: 'p2' }), 'another project')
  assert.ok(!shareCovers({ kind: 'project', targetId: '' }, { id: 'c7', projectId: '' }))
  // An older conversation share shows nothing, not even its own chat.
  assert.ok(!shareCovers({ kind: 'conversation', targetId: 'c1' }, { id: 'c1', projectId: null }))
})

test('a guest runs now with run, or on their own AI; the agent always reads who wrote it', () => {
  assert.ok(guestRunsNow(['view', 'chat', 'run'], null, 'pp1'))
  assert.ok(!guestRunsNow(['view', 'chat'], null, 'pp1'))
  assert.ok(guestRunsNow(['view', 'chat'], 'pp1', 'pp1'))
  assert.ok(!guestRunsNow(['view', 'chat'], 'pp2', 'pp1'))
  assert.equal(guestMessageText('pt-BR', 'Maria', 'oi', true), 'Mensagem de Maria (convidado), enviada pelo dono:\n\noi')
  assert.equal(guestMessageText('en', 'Maria', '/clear', false), 'Message from guest Maria:\n\n/clear')
  assert.equal(memberOwner(null), 'local')
  assert.equal(memberOwner({ name: 'Maria' }), 'Maria')
})
