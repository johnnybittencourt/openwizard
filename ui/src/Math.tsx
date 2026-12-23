// A formula drawn by KaTeX. The library and its stylesheet load the first time a formula appears, not at startup;
// until then (or when the formula is not valid) the source text shows.
import { useEffect, useState } from 'react'

let loaded: Promise<typeof import('katex').default> | undefined
const load = () => (loaded ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([k]) => k.default))

export function Formula({ tex, display }: { tex: string; display: boolean }) {
  const [html, setHtml] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    void load().then((k) => alive && setHtml(k.renderToString(tex, { displayMode: display, throwOnError: false, output: 'htmlAndMathml' })), () => {})
    return () => void (alive = false)
  }, [tex, display])
  const Tag = display ? 'div' : 'span'
  return html === null
    ? <Tag className="md-math-src">{display ? `$$${tex}$$` : `$${tex}$`}</Tag>
    // KaTeX output only: it escapes the source, and throwOnError is off.
    : <Tag className={display ? 'md-math md-math-block' : 'md-math'} dangerouslySetInnerHTML={{ __html: html }} />
}
