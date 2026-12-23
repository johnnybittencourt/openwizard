export function normTarget(t: string): string {
  return t.trim().replace(/\\/g, '/').replace(/\.md$/i, '').toLowerCase()
}

/** Code and comments first, so a [[link]] inside them stays as written. */
const LINK = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))|`[^`\n]+`|<!--[\s\S]*?-->|!?\[\[([^[\]\n|#^]+)(#[^[\]\n|]*)?(?:\|([^[\]\n]*))?\]\]/gm

/** [[note|name]] as a Markdown link to the note it resolves to. One with no note keeps its brackets. */
export function wikiLinksToMarkdown(text: string, links: readonly { target: string; path: string | null }[]): string {
  const paths = new Map(links.map((l) => [l.target, l.path]))
  return text.replace(LINK, (all: string, _fence: string | undefined, target: string | undefined, _anchor: string | undefined, alias: string | undefined) => {
    const path = target && paths.get(normTarget(target))
    return path ? `[${alias?.trim() || target.trim()}](<${path}>)` : all
  })
}
