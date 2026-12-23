// Secret-looking values and path containment for the Second Brain (from the first OpenWizard).
import path from 'node:path'

export interface Finding { level: 'block' | 'warn' /* block: never saved; warn: saved only with force */; kind: string; at: string; sample: string /* first characters only */ }

const SECRET_PATTERNS: [string, RegExp][] = [
  ['API key (sk-…)', /\bsk-[A-Za-z0-9_-]{16,}/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['Bearer token', /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i],
  ['PEM block (key/certificate)', /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}/],
  ['JWT', /\beyJ[\w-]{10,}\.[\w-]{10,}\./],
  ['password in a URL', /\b[a-z][\w+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
  // ponytail: keyword + a value with a digit or symbol; prose ("senha: peça ao gerente") passes. Masked ${…} values pass.
  ['password/token after a keyword', /\b(?:senha|password|passwd|pwd|token|secret|api[_-]?key)(?:\s+\w+){0,3}\s*[:=]\s*(?!\$\{)(?=\S*[\d!@#$%^&*])\S{6,}/i],
]
const HEX_KEY = /\b[0-9a-f]{32,}\b/i
const KEY_WORD = /\b(?:key|keys|token|chave|secret|senha|password|api)\b/i

function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let e = 0
  for (const n of counts.values()) e -= (n / s.length) * Math.log2(n / s.length)
  return e
}

// ponytail: 32+ chars, letters and digits, > 4.2 bits/char. Hex hashes (max 4.0) never trip it; a long random-looking
// id may (that is why it only warns). Tune the threshold if real prompts hit it.
function highEntropy(text: string): string | undefined {
  for (const m of text.matchAll(/[A-Za-z0-9+/_=-]{32,}/g)) {
    const w = m[0]
    // Our own image names (attachments/<time>-<hex>-<name>) look random by design: never a secret.
    if (/^attachments\/[\w-]+$/.test(w)) continue
    if (/[A-Za-z]/.test(w) && /\d/.test(w) && entropy(w) > 4.2) return w
  }
  return undefined
}

/** Secret-looking values in one string. */
export function findSecrets(text: string, at: string): Finding[] {
  const out: Finding[] = []
  for (const [kind, re] of SECRET_PATTERNS) {
    const m = re.exec(text)
    if (m) out.push({ level: 'block', kind, at, sample: `${m[0].slice(0, 4)}…` })
  }
  // A hex key only warns next to a key-like word, so commit hashes in prose stay quiet.
  const hex = KEY_WORD.test(text) ? HEX_KEY.exec(text)?.[0] : undefined
  const h = out.length === 0 ? (highEntropy(text) ?? hex) : undefined
  if (h) out.push({ level: 'warn', kind: 'long random-looking string', at, sample: `${h.slice(0, 4)}…` })
  return out
}

/** The text with every value findSecrets blocks hidden; the name before a password stays. */
export const maskSecrets = (text: string): string => SECRET_PATTERNS.reduce((s, [kind, re]) => s.replace(new RegExp(re, `g${re.flags}`),
  (m) => (kind.startsWith('password') ? m.replace(/(:\/\/|[:=]\s*)\S+$/, '$1<redacted>') : '<redacted>')), text)

const norm = (s: string): string => (process.platform === 'win32' ? path.resolve(s).toLowerCase() : path.resolve(s))
export function isInside(p: string, root: string): boolean {
  const a = norm(p)
  const r = norm(root)
  return a === r || a.startsWith(r.endsWith(path.sep) ? r : r + path.sep)
}
