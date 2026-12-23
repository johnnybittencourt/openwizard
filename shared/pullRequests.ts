// Detects pull requests / merge requests created by shell commands from (input, output). Pure: shared by engine and tests.

export type CreatedChangeRequest = {
  readonly host: string
  readonly owner: string
  readonly repo: string
  readonly number: number
  readonly url: string
}

type HostKind = 'github' | 'gitlab'

// Where a shell starts a command, past `NAME=value` assignments and wrappers like `timeout 60`.
// A create command anywhere else, as in `echo "gh pr create"`, is text, not a command that runs.
const COMMAND_START =
  '(?:^|[;&|({`\\n]|\\b(?:do|then|else)\\s)\\s*(?:(?:\\w+=\\S*|env|time|nohup|timeout\\s+\\S+)\\s+)*'

const HOST_COMMANDS: readonly {
  readonly kind: HostKind
  readonly command: RegExp
  readonly run: RegExp
}[] = [
  {
    kind: 'github',
    command: /\bgh\s+pr\s+create\b/u,
    // The subcommand must end its shell word: `gh pr create#x` runs another one.
    run: new RegExp(`${COMMAND_START}gh\\s+pr\\s+create(?=$|[\\s;&|)])`, 'gu'),
  },
  {
    kind: 'gitlab',
    command: /\bglab\s+mr\s+create\b/u,
    run: new RegExp(`${COMMAND_START}glab\\s+mr\\s+create(?=$|[\\s;&|)])`, 'gu'),
  },
]

const createCommandCount = (code: string): number =>
  HOST_COMMANDS.reduce((count, { run }) => count + [...code.matchAll(run)].length, 0)

// Shell wrappers like `/bin/zsh -lc <script>`, which may quote the script in pieces such as `"a "'`b`'" c"`.
const SHELL_WRAPPER = /^\s*(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(?=["'])([\s\S]*)$/u
const SHELL_WORD_PIECE = /"((?:\\[\s\S]|[^"\\])*)"|'([^']*)'|\\([\s\S])|(\S)/gu
// Heredoc bodies, quoted strings and comments are text a command carries, not commands it runs.
const HEREDOC_BODY =
  /<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n(?:(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)|[\s\S]*$)/gu
const QUOTED_OR_COMMENT = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?<=^|[\s;&|(])#[^\n]*/gmu
const COMMAND_SEPARATOR = /&&|\|\||[;|\n]/u
// Commands that print other change requests' URLs, so output beside them proves nothing.
const LISTS_CHANGE_REQUESTS =
  /\b(?:gh\s+(?:pr\s+(?:list|status)|search\s+prs|api)|glab\s+(?:mr\s+list|api))\b/u
const URL_LINE = /^[ \t]*(https?:\/\/\S+)[ \t]*$/gmu

const GITHUB_PATH = /^\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/([1-9]\d*)\/?$/u
const GITLAB_PATH = /^\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)\/([A-Za-z0-9._-]+)\/-\/merge_requests\/([1-9]\d*)\/?$/u

/** The script a shell input runs, unwrapped from a `sh -lc` wrapper when present. */
export function shellScript(input: string): string {
  const normalized = input.replace(/\r\n/g, '\n')
  const [, wrapped] = SHELL_WRAPPER.exec(normalized) ?? []
  return wrapped === undefined
    ? normalized
    : Array.from(
        wrapped.matchAll(SHELL_WORD_PIECE),
        ([, double, single, escaped, bare]) =>
          double?.replace(/\\(["\\$`])/gu, '$1') ?? single ?? escaped ?? bare ?? '',
      ).join('')
}

/** A script split at command separators that sit outside quotes. */
export function shellSegments(script: string): readonly string[] {
  const segments: string[] = []
  let current = ''
  let quote: string | null = null
  for (let index = 0; index < script.length; index++) {
    const char = script[index] ?? ''
    if (quote !== null) {
      current += char
      if (char === '\\' && quote === '"') current += script[++index] ?? ''
      else if (char === quote) quote = null
      continue
    }
    if (char === "'" || char === '"') quote = char
    if (char === '\\') {
      current += char + (script[++index] ?? '')
      continue
    }
    const pair = script.slice(index, index + 2)
    if (pair === '&&' || pair === '||' || char === ';' || char === '|' || char === '\n') {
      segments.push(current)
      current = ''
      if (pair === '&&' || pair === '||') index++
      continue
    }
    current += char
  }
  segments.push(current)
  return segments
}

/** The commands a script runs, without heredoc bodies, quoted strings or comments. */
export const shellCode = (script: string): string =>
  script.replace(HEREDOC_BODY, '<<').replace(QUOTED_OR_COMMENT, "''")

const validSegment = (s: string): boolean => s !== '.' && s !== '..'

/** Parses a GitHub pull request or GitLab merge request URL into its components, or null. */
export function parseChangeRequestUrl(raw: string): { readonly kind: HostKind; readonly item: CreatedChangeRequest } | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.port || u.search || u.hash || u.username || u.password) return null
  const host = u.hostname.toLowerCase().replace(/^www\./, '')
  if (host === 'github.com') {
    const m = GITHUB_PATH.exec(u.pathname)
    if (!m) return null
    const [, owner, repo, numStr] = m
    if (!owner || !repo || !numStr || !validSegment(owner) || !validSegment(repo)) return null
    const number = Number(numStr)
    if (!Number.isSafeInteger(number) || number < 1) return null
    return {
      kind: 'github',
      item: { host, owner, repo, number, url: `https://${host}/${owner}/${repo}/pull/${number}` },
    }
  }
  if (host === 'gitlab.com') {
    const m = GITLAB_PATH.exec(u.pathname)
    if (!m) return null
    const [, owner, repo, numStr] = m
    if (!owner || !repo || !numStr || !owner.split('/').every(validSegment) || !validSegment(repo)) return null
    const number = Number(numStr)
    if (!Number.isSafeInteger(number) || number < 1) return null
    return {
      kind: 'gitlab',
      item: { host, owner, repo, number, url: `https://${host}/${owner}/${repo}/-/merge_requests/${number}` },
    }
  }
  return null
}

/**
 * The change requests a shell command opened: URLs on lines of their own in the output of a
 * command that runs a host's create command. One the command also names, as `gh pr view 12`
 * does, existed before it ran. More URLs than create commands means something else printed
 * some, such as `gh pr list`, so none are taken.
 */
export function changeRequestsCreatedBy(input: string, output: string): CreatedChangeRequest[] {
  if (!HOST_COMMANDS.some(({ command }) => command.test(input))) return []
  const script = shellScript(input)
  const code = shellCode(script)
  const creates = createCommandCount(code)
  if (creates === 0) return []
  const otherCommands = code
    .split(COMMAND_SEPARATOR)
    .filter((part) => createCommandCount(part) === 0)
    .join('\n')
  if (LISTS_CHANGE_REQUESTS.test(otherCommands)) return []
  const otherScript = shellSegments(script)
    .filter((segment) => createCommandCount(shellCode(segment)) === 0)
    .join('\n')
  const creators = new Set<HostKind>(
    HOST_COMMANDS.filter(({ run }) => code.match(run) !== null).map(({ kind }) => kind),
  )
  const normalizedOutput = output.replace(/\r\n/g, '\n')
  const created = new Map<string, CreatedChangeRequest>()
  for (const match of normalizedOutput.matchAll(URL_LINE)) {
    const rawUrl = match[1]
    if (!rawUrl) continue
    const parsed = parseChangeRequestUrl(rawUrl)
    // Only the host whose create command ran can have printed a new change request.
    if (parsed === null || !creators.has(parsed.kind)) continue
    const { item } = parsed
    const named = new RegExp(`(?:^|(?<=[\\s#/=("']))${item.number}(?=$|[\\s);&|/"'])`, 'u')
    // Quoted text in the other commands counts, as in `printf '.../pull/12'`.
    if (named.test(otherScript)) continue
    const key = `${item.host.toLowerCase()}/${item.owner.toLowerCase()}/${item.repo.toLowerCase()}#${item.number}`
    created.set(key, item)
  }
  return created.size > creates ? [] : [...created.values()]
}
