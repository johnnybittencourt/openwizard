import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'
import {
  buildSkillDraftPrompt,
  cleanSkillReply,
  parseSkillMd,
  SkillError,
  skillFolders,
} from './skills.js'

const GOOD =
  '---\nname: ship-release\ndescription: Cut a release. Use when shipping.\n---\n# Ship\n1. Tag it\n'

describe('parseSkillMd', () => {
  it('reads name and description (unquoted and quoted)', () => {
    assert.deepEqual(parseSkillMd(GOOD), {
      name: 'ship-release',
      description: 'Cut a release. Use when shipping.',
    })
    assert.deepEqual(
      parseSkillMd(
        '---\nname: "ship-release"\ndescription: "Cut a release: fast. Use when shipping."\n---\n# Ship\n1. Tag it\n',
      ),
      {
        name: 'ship-release',
        description: 'Cut a release: fast. Use when shipping.',
      },
    )
    assert.deepEqual(
      parseSkillMd(
        "---\nname: 'ship-release'\ndescription: 'It''s fast. Use when shipping.'\n---\n# Ship\n1. Tag it\n",
      ),
      {
        name: 'ship-release',
        description: "It's fast. Use when shipping.",
      },
    )
  })

  for (const [label, content] of [
    ['no frontmatter', '# Just text\n1. a'],
    ['bad name', '---\nname: Ship Release\ndescription: x\n---\nbody'],
    ['path-like name', '---\nname: ../evil\ndescription: x\n---\nbody'],
    ['no description', '---\nname: ok\n---\nbody'],
    ['no body', '---\nname: ok\ndescription: x\n---\n\n'],
    ['bad yaml', '---\nname: [\ndescription: x\n---\nbody'],
    ['unclosed double quote', '---\nname: ok\ndescription: "oops\n---\nbody'],
    ['unclosed single quote', "---\nname: ok\ndescription: 'oops\n---\nbody"],
  ] as const) {
    it(`rejects ${label}`, () => {
      assert.throws(
        () => parseSkillMd(content),
        (err: unknown) => err instanceof SkillError && err.status === 400,
      )
    })
  }
})

describe('cleanSkillReply', () => {
  it('unwraps a code fence and ends with a newline', () => {
    assert.equal(
      cleanSkillReply('```markdown\n---\nname: a\n---\nx\n```'),
      '---\nname: a\n---\nx\n',
    )
    assert.equal(cleanSkillReply('  plain  '), 'plain\n')
  })
})

describe('skillFolders', () => {
  it('uses .claude for claude and .agents for every other provider', () => {
    assert.deepEqual(
      skillFolders({ provider: 'claude', home: '/h', projectRoot: '/p', join: path.posix.join }),
      {
        personal: '/h/.claude/skills',
        project: '/p/.claude/skills',
      },
    )
    assert.deepEqual(
      skillFolders({ provider: 'codex', home: '/h', projectRoot: null, join: path.posix.join }),
      {
        personal: '/h/.agents/skills',
        project: null,
      },
    )
    assert.deepEqual(
      skillFolders({ provider: 'gemini', home: '/h', projectRoot: '/p' }),
      {
        personal: '/h/.agents/skills',
        project: '/p/.agents/skills',
      },
    )
  })
})

describe('buildSkillDraftPrompt', () => {
  it('revises only when there is a draft and feedback', () => {
    assert.ok(!buildSkillDraftPrompt().includes('<feedback>'))
    const revise = buildSkillDraftPrompt({ previous: 'D', feedback: 'F' })
    assert.ok(revise.includes('<draft>\nD\n</draft>'))
    assert.ok(revise.includes('<feedback>\nF\n</feedback>'))
  })
})
