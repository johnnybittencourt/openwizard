// Adapter registry. Caps live on each adapter; this file only collects them.
import type { ProviderAdapter, ProviderId } from '../model.js'
import { antigravity, auggie, copilot, cursor, droid, gemini, goose, grok, kiro, qwen } from './acp.js'
import { claude } from './claude.js'
import { codex } from './codex.js'
import { openai } from './openai.js'
import { opencode } from './opencode.js'

export const ADAPTERS: Record<ProviderId, ProviderAdapter> = { claude, codex, opencode, gemini, openai,
  cursor, copilot, grok, kiro, antigravity, qwen, goose, auggie, droid }

/** CLI versions our recordings were made with. An installed version not listed here => notice 'version_untested'.
 *  gemini: recorded with an API key through the CLI (turn, load, cancel, permission). */
export const TESTED: Partial<Record<ProviderId, readonly string[]>> = {
  claude: ['2.1.302', '2.1.356'],
  codex: ['0.164.0-alpha.11.1', '0.166.0'],
  opencode: ['1.19.3'],
  gemini: ['0.66.0'],
  antigravity: ['1.5.17'], // Google sign-in: turn, load, cancel, permission
}
