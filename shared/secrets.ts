// Secret-looking values: what the Second Brain refuses to save, and what the message box asks about before sending.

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
  ['password in a URL', /\b[a-z][\w+.-]{0,40}:\/\/[^\s/:@]+:[^\s/@]+@/i],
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

/** What the message box also asks about; too loose for notes, where a finding refuses the save: a settings line (DB_PASSWORD=…),
 *  a quoted value ("apiKey": "…"), and "a senha é …". */
const BOX_PATTERNS: [string, RegExp][] = [
  ...SECRET_PATTERNS,
  ['password/token in a settings line', /\b[A-Z0-9_]{0,40}(?:PASSWORD|PASSWD|PWD|SENHA|_PASS|SECRET|TOKEN|(?:API|ACCESS|PRIVATE|AUTH|SECRET)_?KEY)\s*[:=]\s*(?=\S*[\d!@#$%^&*])\S{6,}/],
  ['password/token in quotes', /(?:senha|password|passwd|pwd|secret|token|(?:api|access|private|auth)[_-]?key)["']?\s*[:=]\s*["'](?=\S*[\d!@#$%^&*])\S{6,}/i],
  // Code names its values like this too: only a value that no variable would be called (nameLike) counts.
  ['password/token in a lowercase line', /\b(?!next_|page_)(?:[a-z0-9]{1,20}[_-]){0,5}(?:senha|password|passwd|pwd|secret|token|(?:api|access|private|auth|secret)[_-]?key)\s*[:=]\s*(?=[^\s&,;]*\d)[^\s&,;"'`]{8,}/],
  ['password said', /\b(?:senha|password|passwd)(?:\s+\w+){0,3}\s+(?:é|is)\s+(?=\S*\d)\S{6,}/i],
]

/** Where a pasted text stops being read: some patterns rescan a long run of letters and dots at each dot. */
const MAX_READ = 20_000
const PLACEHOLDER = /^(?:your|my|seu|sua|minha|meu|example|exemplo|change|senha|password)|x{4,}|\*{3,}|\.{3}|…|example|exemplo|placeholder/i
/** Code that reads a value, not the value: process.env.X, getToken(id), ["key"], <your key>, a link, a path. */
const CODE = /^(?:[<[({$%]|[\w$.]+[([]|(?:process|import|os|env|secrets|req|config|this|self)\b\.|https?:|[a-z]:[\\/]|\.{0,2}\/)|=>/i

/** Words with at most a number after each: user_token_2024, settings.secret2, refreshToken2. */
const nameLike = (value: string): boolean => value.split(/[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])/).every((w) => /^[A-Za-z]*\d{0,4}$/.test(w))

/** Also a part of one of them, or one typed on: closed halfway through a password, the question does not return at its next letter. */
const wasAsked = (value: string, asked: ReadonlySet<string>): boolean => [...asked].some((a) => a.startsWith(value) || value.startsWith(a))

/** The first key or password a person seems to be about to send, besides the ones they were `asked` about; null when none. Narrower than findSecrets, which guards what
 *  is kept forever: code, examples and local addresses pass, and a random-looking string alone is not enough. */
export function pastedSecret(text: string, asked: ReadonlySet<string> = new Set()): string | null {
  const read = text.slice(0, MAX_READ)
  for (const [kind, re] of BOX_PATTERNS)
    for (const m of read.matchAll(new RegExp(re, `g${re.flags}`))) {
      if (kind.startsWith('PEM')) {
        if (/PRIVATE KEY/.test(m[0]) && !wasAsked(m[0], asked)) return m[0]
        continue
      }
      const said = kind === 'password said'
      const named = said || kind.startsWith('password/token')
      const value = (said ? m[0].replace(/^.*\s(?:é|is)\s+/is, '') : named ? m[0].replace(/^[^:=]*[:=]\s*/, '') : kind.startsWith('Bearer') ? m[0].replace(/^\S+\s+/, '') : kind.startsWith('password in') ? m[0].replace(/^.*:/, '').slice(0, -1) : m[0])
        .replace(/^["'`]+|["'`,;.)}\]]+$/g, '')
      if (wasAsked(value, asked) || PLACEHOLDER.test(value)) continue
      if (named && (value.length < 6 || CODE.test(value) || (/^[\d.,]+$/.test(value) && !/senha|passw|pwd/i.test(m[0])))) continue
      if (kind.includes('lowercase') && nameLike(value)) continue
      if (kind.startsWith('Bearer') && !/\d/.test(value)) continue
      if (kind.startsWith('password in') && (CODE.test(value) || /^(?:localhost|127\.|\[::1)/.test(read.slice(m.index + m[0].length)))) continue
      return value
    }
  return null
}
