import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { en as engineEn } from '../shared/i18n/e5/engine.js'
import { en } from '../shared/i18n/en.js'
import { format, resolveLang, type Key } from '../shared/i18n/index.js'
import { ptBase, ptBR } from '../shared/i18n/pt-BR.js'
import { botTemplates } from '../ui/src/botTemplates.js'
import { TEAM_TEMPLATES, teamOfTemplate } from '../ui/src/teamTemplates.js'
import { THEMES, themeName } from '../ui/src/themes.js'

const keys = Object.keys(ptBR) as Key[]
const placeholders = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort()

test('en has every key and no extra ones, none empty', () => {
  assert.deepEqual(Object.keys(en).sort(), [...keys].sort())
  for (const k of keys) {
    assert.ok(ptBR[k].trim(), `pt-BR ${k} empty`)
    assert.ok(en[k].trim(), `en ${k} empty`)
  }
})

test('placeholders and plural shape match across languages', () => {
  for (const k of keys) {
    assert.deepEqual(placeholders(en[k]), placeholders(ptBR[k]), k)
    const forms = [ptBR[k].split('|'), en[k].split('|')]
    assert.equal(forms[0]!.length, forms[1]!.length, `${k} plural in one language only`)
    if (forms[0]!.length > 1) {
      for (const f of forms) {
        assert.equal(f.length, 2, `${k} needs exactly one|other`)
        for (const form of f) assert.ok(form.trim() && form.includes('{n}'), `${k} form "${form}" must use {n}`)
      }
    }
  }
})

test('format fills placeholders and picks plurals', () => {
  assert.equal(format('pt-BR', 'chat.hero', { project: 'site' }), 'O que vamos criar em site?')
  assert.equal(format('en', 'chat.hero', { project: 'site' }), 'What should we build in site?')
  assert.equal(format('pt-BR', 'side.agents', { n: 1 }), '1 agente')
  assert.equal(format('pt-BR', 'side.agents', { n: 2 }), '2 agentes')
  assert.equal(format('pt-BR', 'side.agents', { n: 0 }), '0 agentes')
  assert.equal(format('en', 'side.people', { n: 1 }), '1 person')
  assert.equal(format('en', 'side.people', { n: 3 }), '3 people')
  assert.equal(format('en', 'voice.reading'), '{agent} · reading…', 'missing var stays visible')
  assert.equal(format('pt-BR', 'common.send'), 'Enviar')
})

test('resolveLang prefers pt-BR unless the first language is English', () => {
  assert.equal(resolveLang([]), 'pt-BR')
  assert.equal(resolveLang(['pt-BR', 'en']), 'pt-BR')
  assert.equal(resolveLang(['en-US', 'pt-BR']), 'en')
  assert.equal(resolveLang(['EN']), 'en')
  assert.equal(resolveLang(['es-ES', 'en']), 'pt-BR')
})

// Chat texts: each area file keeps its own prefixes (E3 error.<code> texts live in e3/shell next to the E2 ones).
const files = { 'e2/agent': ['agent.'], 'e2/shell': ['side.', 'conv.', 'panel.', 'hdr.', 'toast.', 'proj.', 'nav.', 'band.', 'error.'],
  'e2/timeline': ['tl.', 'tool.'], 'e2/cards': ['md.', 'card.'], 'e2/composer': ['cmp.', 'chat.'],
  'e3/composer': ['queue.', 'steer.', 'ask.', 'act.', 'where.', 'planc.', 'cmt.'], 'e3/changes': ['diff.', 'preview.'],
  'e3/timeline': ['rew.', 'fork.', 'plan.', 'wtc.', 'tl.', 'notice.rewound', 'notice.forked', 'notice.worktree'],
  'e3/git': ['git.', 'commit.', 'push.', 'pr.', 'pact.', 'term.'], 'e3/pulls': ['pull.'], 'e3/shell': ['settings.', 'panel.', 'error.'], 'e4/settings': ['sp.'], 'e5/library': ['bots.', 'conn.item.'], 'e5/engine': ['say.'], 'e5/features': ['td.', 'slash.', 'strip.', 'envid.', 'upd.', 'pal.', 'error.', 'side.', 'cmd.'] } as const

test('chat catalogs: own prefixes, en complete, no key defined in two modules', async () => {
  const seen = new Map<string, string>(Object.keys(ptBase).map((k) => [k, 'base']))
  for (const [file, prefixes] of Object.entries(files)) {
    const m = (await import(`../shared/i18n/${file}.js`)) as { pt: Record<string, string>; en: Record<string, string> }
    assert.deepEqual(Object.keys(m.en).sort(), Object.keys(m.pt).sort(), `${file}: en keys`)
    for (const k of Object.keys(m.pt)) {
      assert.ok(prefixes.some((p) => k.startsWith(p)), `${file}: ${k} outside ${prefixes.join(' ')}`)
      assert.ok(!seen.has(k), `${k} in ${file} and ${seen.get(k)}`)
      seen.set(k, file)
    }
  }
  assert.equal(seen.size, keys.length, 'a module is not spread into pt-BR.ts')
})

test('built-in themes are called in the person\'s language, one of their own as they named it', () => {
  const t = (k: Key) => format('en', k)
  assert.deepEqual(THEMES.map((th) => themeName(t, th)), ['OpenWizard', 'Midnight', 'Graphite', 'Forest', 'Amethyst', 'Paper', 'Mist'])
  assert.equal(themeName(t, { id: 'custom-1', name: 'Meu tema' }), 'Meu tema')
})

test('the engine speaks through the catalogs: no sentence in Portuguese in its code, nor in its English texts', () => {
  const root = path.resolve(import.meta.dirname, '..', '..')
  const found: string[] = []
  for (const dir of ['engine', 'engine/brain', 'engine/providers'])
    for (const f of fs.readdirSync(path.join(root, dir)).filter((x) => /\.ts$/.test(x) && !/\.test\.ts$|kit\.ts$|^fake-|^recording\.ts$/.test(x))) {
      const code = fs.readFileSync(path.join(root, dir, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '')
      for (const [s] of code.matchAll(/'(?:[^'\\\n]|\\.)* (?:[^'\\\n]|\\.)*'|`[^`]* [^`]*`/g)) if (/[ãõçáéíóúâêô]/i.test(s) && !s.includes('.replace(')) found.push(`${dir}/${f}: ${s.slice(0, 80)}`)
    }
  assert.deepEqual(found, [])
  for (const [k, v] of Object.entries(engineEn)) assert.ok(!/[ãõçáéíóúâêô]/i.test(v) && v !== (ptBR as Record<string, string>)[k], k)
})

test('every refusal and HTTP code has a text that says what to do', () => {
  const codes = ['not_found', 'busy', 'name_required', 'in_project', 'attachment_missing', 'image_too_large', 'disk_full',
    'too_long', 'empty', 'archived', 'agent_archived', 'agent_not_found', 'exists', 'bad_id', 'bad_cwd', 'cwd_unavailable', 'copy_branch_gone', 'copy_not_back', 'project_folder_missing', 'folder_taken',
    'message_id_taken', 'not_resendable', 'already_resent', 'expired', 'not_pending', 'not_queued', 'bad_name', 'too_large', 'missing',
    '400', '401', '409', '411', '413', '503', 'fallback',
    // E3 commands and routes
    'plan_unsupported', 'rewinding', 'other_lane', 'already_restored', 'bad_answer', 'not_first', 'queue_not_empty', 'busy_folder',
    'no_checkpoint', 'too_late', 'not_stable', 'bad_worktree', 'bad_prefix', 'no_commits', 'bad_branch', 'git_busy', 'busy_agent',
    'in_progress', 'no_identity', 'signing', 'confirm_default', 'lfs', 'bad_path', 'pm_missing', 'not_repo', 'detached', 'no_remote',
    'no_upstream', 'nothing', 'not_github', 'gh_missing', 'gh_login', 'auth', 'rejected_non_ff', 'rejected_remote', 'unreachable', 'lock',
    'other', 'git_old', 'running', 'too_many', 'binary', 'too_big', 'locked', 'changed_after', 'changed_after_rewind', 'rollback_failed',
    'no_backup', 'interrupted', 'no_start', 'rewind_unsupported', 'no_session', 'instructions_too_long', 'bad_request', 'not_ready', '404', '501',
    // the composer strip's branch picker
    'bad_branch_name', 'branch_dirty', 'branch_elsewhere', 'branch_exists', 'branch_unknown']
  for (const c of codes) assert.ok((ptBR as Record<string, string>)[`error.${c}`], `error.${c}`)
})

test('key prefixes name an area, never a delivery stage', () => {
  for (const k of keys) assert.doesNotMatch(k, /^[a-z]+\d+\./i, k)
})

test('library bots and ready-made teams come whole in the person\'s language, with the same ids and avatars', () => {
  const pt = botTemplates((k) => format('pt-BR', k)), en = botTemplates((k) => format('en', k))
  const shape = (l: typeof pt) => l.map((b) => [b.id, b.avatar, b.skills.length, b.suggestions.length, b.instructions.split('\n').length])
  assert.deepEqual(shape(en), shape(pt))
  en.forEach((b, i) => assert.notEqual(b.instructions, pt[i]!.instructions, b.id))
  const lia = teamOfTemplate(TEAM_TEMPLATES.find((x) => x.id === 'support')!, (k) => format('en', k)).members[0]!.bot!
  assert.match(lia.instructions, /^You are Lia[^]*\n\nYour skills:\n- Error diagnosis/)
  assert.equal(lia.persona.template, 'support')
})

test('the first-use path speaks plain words', () => {
  const path = /^(cmp\.ai\.|proj\.(openFolder|folder)|hdr\.(level|modelDefault)|mdl\.empty|onb\.moreAis|bots\.noProvider|notice\.exhausted|error\.(provider_disabled|account|sign_in_unsupported)|mp\.desc\.default|mp\.access\.|providers\.(desc|add|provider|presets|label|none|delete|installHint|st\.)|chat\.(placeholder|heroNone)|sp\.share\.|share\.(mode|new|what|scopeDesc))/
  for (const [lang, all] of [['pt-BR', ptBR], ['en', en]] as const)
    for (const k of keys.filter((x) => path.test(x)))
      assert.doesNotMatch(all[k], /\bCLIs?\b|skills|worktree|PowerShell|inst[aâ]ncia|\binstance\b|provedor|provider|preset|autenticad|authenticated|par a par|peer to peer/i, `${lang} ${k}`)
})
