// katex ships no types; only what Math.tsx calls.
declare module 'katex' {
  const katex: { renderToString(tex: string, options: { displayMode: boolean; throwOnError: boolean; output: 'htmlAndMathml' | 'html' | 'mathml' }): string }
  export default katex
}
declare module 'katex/dist/katex.min.css'
