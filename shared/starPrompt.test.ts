import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  canShowStarPrompt,
  INITIAL_STAR_PROMPT_STATE,
  isStarPromptEligible,
  isStarPromptTerminal,
  parseStarPromptState,
  quietWindowRemainingMs,
  recordCompletedTurn,
  recordNeverShow,
  recordPlainDismiss,
  recordSessionLaunch,
  recordStarred,
  STAR_DISMISS_COOLDOWN_MS,
  STAR_MAX_DISMISSALS,
  STAR_MIN_SESSIONS,
  STAR_MIN_TURNS,
  STAR_QUIET_WINDOW_MS,
  STAR_REPO,
  STAR_REPO_URL,
  type StarPromptContext,
  type StarPromptState,
} from './starPrompt.js'

const DAY = 24 * 60 * 60 * 1000
const T0 = 1_750_000_000_000

const idleCtx = (overrides: Partial<StarPromptContext> = {}): StarPromptContext => ({
  now: T0,
  promptedThisSession: false,
  hasActiveTurn: false,
  hasPendingAttention: false,
  modalOpen: false,
  isGuest: false,
  lastTypingAt: 0,
  ...overrides,
})

const eligibleState = (): StarPromptState => ({
  ...INITIAL_STAR_PROMPT_STATE,
  sessions: STAR_MIN_SESSIONS,
  completedTurns: STAR_MIN_TURNS,
})

test('repo constants point to johnnybittencourt/openwizard', () => {
  assert.equal(STAR_REPO, 'johnnybittencourt/openwizard')
  assert.equal(STAR_REPO_URL, 'https://github.com/johnnybittencourt/openwizard')
})

test('never shows on first launch even with many completed turns', () => {
  let state = recordSessionLaunch(INITIAL_STAR_PROMPT_STATE)
  for (let i = 0; i < STAR_MIN_TURNS + 5; i++) state = recordCompletedTurn(state)
  assert.equal(state.sessions, 1)
  assert.equal(isStarPromptEligible(state, T0), false)
  assert.equal(canShowStarPrompt(state, idleCtx()), false)
})

test('never shows before enough completed turns', () => {
  let state = INITIAL_STAR_PROMPT_STATE
  for (let i = 0; i < STAR_MIN_SESSIONS; i++) state = recordSessionLaunch(state)
  for (let i = 0; i < STAR_MIN_TURNS - 1; i++) state = recordCompletedTurn(state)
  assert.equal(isStarPromptEligible(state, T0), false)
  state = recordCompletedTurn(state)
  assert.equal(isStarPromptEligible(state, T0), true)
  assert.equal(canShowStarPrompt(state, idleCtx()), true)
})

test('never shows mid-task, during pending attention, in a modal, for a guest, or while typing', () => {
  const state = eligibleState()
  assert.equal(canShowStarPrompt(state, idleCtx({ hasActiveTurn: true })), false)
  assert.equal(canShowStarPrompt(state, idleCtx({ hasPendingAttention: true })), false)
  assert.equal(canShowStarPrompt(state, idleCtx({ modalOpen: true })), false)
  assert.equal(canShowStarPrompt(state, idleCtx({ isGuest: true })), false)
  assert.equal(canShowStarPrompt(state, idleCtx({ promptedThisSession: true })), false)

  // Quiet window after typing
  assert.equal(canShowStarPrompt(state, idleCtx({ lastTypingAt: T0 - 200 })), false)
  assert.equal(quietWindowRemainingMs(T0 - 200, T0), STAR_QUIET_WINDOW_MS - 200)
  assert.equal(canShowStarPrompt(state, idleCtx({ lastTypingAt: T0 - STAR_QUIET_WINDOW_MS })), true)
  assert.equal(quietWindowRemainingMs(T0 - STAR_QUIET_WINDOW_MS, T0), 0)
})

test('plain dismiss enforces multi-day cooldown and stops permanently after max dismissals', () => {
  let state = eligibleState()

  for (let i = 1; i < STAR_MAX_DISMISSALS; i++) {
    const dismissAt = T0 + i * 10 * DAY
    state = recordPlainDismiss(state, dismissAt)
    assert.equal(state.dismissCount, i)
    assert.equal(isStarPromptTerminal(state), false)
    assert.equal(isStarPromptEligible(state, dismissAt + DAY), false)
    assert.equal(isStarPromptEligible(state, dismissAt + STAR_DISMISS_COOLDOWN_MS - 1), false)
    assert.equal(isStarPromptEligible(state, dismissAt + STAR_DISMISS_COOLDOWN_MS), true)
  }

  const finalDismissAt = T0 + 100 * DAY
  state = recordPlainDismiss(state, finalDismissAt)
  assert.equal(state.dismissCount, STAR_MAX_DISMISSALS)
  assert.equal(isStarPromptTerminal(state), true)
  assert.equal(isStarPromptEligible(state, finalDismissAt + 365 * DAY), false)
})

test('starred and neverShow are permanent and stop counter updates', () => {
  const starred = recordStarred(eligibleState())
  assert.equal(isStarPromptTerminal(starred), true)
  assert.equal(isStarPromptEligible(starred, T0 + 365 * DAY), false)
  assert.deepEqual(recordSessionLaunch(starred), starred)
  assert.deepEqual(recordCompletedTurn(starred), starred)

  const never = recordNeverShow(eligibleState())
  assert.equal(isStarPromptTerminal(never), true)
  assert.equal(isStarPromptEligible(never, T0 + 365 * DAY), false)
  assert.deepEqual(recordSessionLaunch(never), never)
  assert.deepEqual(recordCompletedTurn(never), never)
})

test('parseStarPromptState handles missing, corrupt, and valid JSON', () => {
  assert.deepEqual(parseStarPromptState(null), INITIAL_STAR_PROMPT_STATE)
  assert.deepEqual(parseStarPromptState('not-json'), INITIAL_STAR_PROMPT_STATE)
  assert.deepEqual(parseStarPromptState('[]'), INITIAL_STAR_PROMPT_STATE)
  assert.deepEqual(
    parseStarPromptState(JSON.stringify({ sessions: -3, completedTurns: 4.9, starred: false, neverShow: 'yes', dismissCount: 2, dismissedAt: T0 })),
    { sessions: 0, completedTurns: 4, starred: false, neverShow: false, dismissCount: 2, dismissedAt: T0 },
  )
})
